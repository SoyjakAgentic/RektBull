/**
 * Copy budgets in DEX pools (src/trade/dexBudgets.js), on the real database with a stand-in chain
 * (test/helpers/dexBudgetChain.js: an RPC answering as the DEX Budgets contract and the tokens, refusing any trade
 * without the checker's signature for exactly that trade, once), and the checks service in the same
 * process with its own key:
 *   - off until set up, the checks service's key included;
 *   - a budget prepared (the wrap, the approval and openBudget naming the executor and the checks service, the pool
 *     depth and the price impact; the worst case on DEX pools in its disclosure), opened from its receipt;
 *   - a followed wallet's buy: the pool it swapped in, found among the routes the contract's factories record, the
 *     checks, the checks service's signature, the contract's own price, then the buy sent;
 *   - a copy that would pay far over the wallet's price, a budget naming another checker (the checks service
 *     refuses it), a coin with no pool in the budget's quote: nothing sent;
 *   - the wallet selling: the copy sold in the same pool, with the checks service's signature of that sale;
 *   - a coin no venue the contract has holds a pool of: bought and sold through 0x once a 0x API key is set, the
 *     coins to the user's hold and the proceeds to the contract, with the checks service's signature of the calldata;
 *   - the copy settings changed without a signature; cancelling and withdrawing.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { DATABASE_URL: DB || '', JWT_SECRET: 'test-secret' });
const env = require('../src/config/env');
const tx = require('../src/trade/dexBudgetTx');
const params = require('../src/trade/dexBudgetParams');
const budgets = require('../src/trade/dexBudgets');
const { standIn, E18, CONTRACT } = require('./helpers/dexBudgetChain');
// DexScreener's pairs of a coin (the pool finder's second source): none here, so no test reaches the network; the 0x
// tests in test/checks.test.js and test/dexBudgetPools.test.js give it pairs of their own.
require('../src/providers/dexscreener').tokenPairs = async () => [];

const WETH = params.PARAMS.base.wrapped.toLowerCase();
const USDC = params.PARAMS.base.stableQuotes[0].toLowerCase();
const COIN = '0x' + 'c0'.repeat(20);
const LONELY = '0x' + 'c1'.repeat(20); // a coin with no pool in WETH
const FOLLOWED = '0x' + 'cc'.repeat(20);
const V2_POOL = '0x' + 'a2'.repeat(20);
const AERO_POOL = '0x' + 'ae'.repeat(20);
const AERO = { venue: params.venueId('base', 'Aerodrome'), fee: 0, tickSpacing: 0, native: false };
const UNIV2 = { venue: params.venueId('base', 'Uniswap v2'), fee: 0, tickSpacing: 0, native: false };

test('off until set up, and the routes a coin may trade on', () => {
  const saved = { ...env };
  try {
    Object.assign(env, { dexBudgetsEnabled: false });
    assert.match(budgets.config().off, /once RektBull's DEX Budgets contract has been audited and deployed/);
    Object.assign(env, { dexBudgetsEnabled: true, dexBudgets: { base: CONTRACT, solana: 'x' }, memeBudgetsExecutor: '0x' + 'e'.repeat(40), dexBudgetsChecker: '' });
    assert.match(budgets.config().off, /DEX_BUDGETS_CHECKER/);
    Object.assign(env, { dexBudgetsChecker: '0x' + 'e'.repeat(40) });
    assert.match(budgets.config().off, /DEX_BUDGETS_CHECKER/, 'never the executor\'s key');
    Object.assign(env, { dexBudgetsChecker: '0x' + 'd'.repeat(40) });
    assert.deepEqual(budgets.config().contracts, { base: CONTRACT });
  } finally { Object.assign(env, saved); }
  // Every venue's routes: v2 pools once, v3 pools per fee tier, Slipstream per tick spacing, v4 with and without native ETH.
  const r = tx.candidates('base', WETH);
  assert.equal(r.filter(x => x.name === 'Uniswap v3').length, tx.V3_FEES.length);
  assert.equal(r.filter(x => x.name === 'Aerodrome Slipstream').length, tx.SLIPSTREAM_TICKS.length);
  assert.equal(r.filter(x => x.name === 'Uniswap v4').length, tx.V4_POOLS.length * 2);
  assert.equal(tx.candidates('base', USDC).filter(x => x.native).length, 0, 'native only with the wrapped coin');
  // A v4 pool's id is the PoolManager's: keccak of its key, the currencies sorted, no hook.
  const id = tx.v4PoolId(COIN, WETH, { fee: 3000, tickSpacing: 60, native: true });
  assert.equal(id, ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'address', 'uint24', 'int24', 'address'], [ethers.ZeroAddress, COIN, 3000, 60, ethers.ZeroAddress])));
  const manager = params.PARAMS.base.venues.find(v => v.name === 'Uniswap v4').factory;
  const seen = tx.poolsIn('base', [{ address: AERO_POOL, topics: [] }, { address: manager, topics: ['0x01', id] }]);
  assert.deepEqual(seen, { addresses: [AERO_POOL, manager.toLowerCase()], v4: [id], v4Fees: {} });
});

test('Robinhood Chain: its venues and quote assets, and a v4 pool with an unusual fee found from the wallet\'s own swap', async () => {
  const p = params.PARAMS.robinhood;
  assert.deepEqual(p.venues.map(v => v.name), ['Uniswap v2', 'Uniswap v3', 'SushiSwap v3', 'Uniswap v4']);
  assert.deepEqual(budgets.quotesOf('robinhood').map(q => [q.symbol, q.decimals]), [['WETH', 18], ['USDG', 6]]);
  assert.equal(budgets.CHAINS.robinhood.chainId, 4663);
  const usdg = p.stableQuotes[0].toLowerCase();
  // ORBIO/USDG on Robinhood Chain's PoolManager: fee 0.8%, tick spacing 80, no hook (its id read onchain, 6 December 2026).
  const ORBIO = '0xaa07a0e9209e16ac99708c3ec70159c6ef3128a3';
  const ORBIO_ID = '0xea9f200e13055b82f175f44f592c4c13dd8c9d9320a66487d3c5cd90d68550ef';
  assert.equal(tx.candidates('robinhood', usdg).some(r => r.fee === 8000), false, 'not among the usual pairs');
  // Its Swap event names the pool and the fee charged.
  const manager = p.venues[3].factory;
  const word = n => ethers.toBeHex(BigInt.asUintN(256, BigInt(n)), 32).slice(2);
  const swap = { address: manager, topics: [ethers.id('Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)'), ORBIO_ID, '0x' + '00'.repeat(12) + 'ab'.repeat(20)], data: '0x' + [-1000, 5000, 2n ** 96n, 10n ** 18n, -60, 8000].map(word).join('') };
  const seen = tx.poolsIn('robinhood', [swap]);
  assert.deepEqual(seen.v4Fees, { [ORBIO_ID]: 8000 });
  assert.deepEqual(await tx.v4RouteOf('robinhood', ORBIO, usdg, ORBIO_ID, 8000), { venue: 4, fee: 8000, tickSpacing: 80, native: false, name: 'Uniswap v4' });
  // With native ETH when the quote is WETH; nothing for a pool with a hook, or with no fee seen.
  const nativeId = tx.v4PoolId(ORBIO, p.wrapped, { fee: 2690, tickSpacing: 54, native: true });
  assert.equal((await tx.v4RouteOf('robinhood', ORBIO, p.wrapped, nativeId, 2690)).native, true);
  const hooked = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'address', 'uint24', 'int24', 'address'], [usdg, ORBIO, 3000, 60, '0x' + '11'.repeat(20)]));
  assert.equal(await tx.v4RouteOf('robinhood', ORBIO, usdg, hooked, 3000), null);
  assert.equal(await tx.v4RouteOf('robinhood', ORBIO, usdg, ORBIO_ID, undefined), null);
  // The copy buys in that pool once the contract's lookup finds it; until then it isn't a route.
  const chain = standIn('robinhood');
  budgets._setProvider(() => chain.provider());
  try {
    const robin = CONTRACT;
    const none = await budgets.routeFor('robinhood', robin, ORBIO, usdg, seen);
    assert.ok(none.none, 'not initialised: no route');
    chain.pools.set([ORBIO, usdg, 4, 8000, 80, false].map(x => String(x).toLowerCase()).join(':'), manager);
    const got = await budgets.routeFor('robinhood', robin, ORBIO, usdg, seen);
    assert.equal(got.matched, true);
    assert.deepEqual([got.route.venue, got.route.fee, got.route.tickSpacing, got.route.native, got.route.v4Id], [4, 8000, 80, false, ORBIO_ID]);
  } finally { budgets._setProvider(null); }
});

test('copy budgets in DEX pools, end to end: opened, a copy in the wallet\'s pool with the checks service\'s signature, refusals, the sale', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const user = ethers.Wallet.createRandom();
  const exec = ethers.Wallet.createRandom();
  const checker = ethers.Wallet.createRandom();
  const owner = user.address.toLowerCase();
  const executor = exec.address.toLowerCase();
  const saved = { ...env };
  // The checks service signs with its own key; a dev key may only sign on a test network, so Base is Base Sepolia here.
  const chainId = params.PARAMS.base.chainId;
  params.PARAMS.base.chainId = 84532;
  Object.assign(env, {
    dexBudgetsEnabled: true, dexBudgets: { base: CONTRACT }, memeBudgetsExecutor: executor, dexBudgetsChecker: checker.address.toLowerCase(), memePrivateSend: {},
    devCheckerKey: checker.privateKey, kmsCheckerKeyVersion: '', serviceRole: 'all', checksServiceUrl: '', checksTtlSeconds: 120, sniperSlippageBps: 1500, memeOrdersExecutor: '', sessionKeyAddress: '',
    zeroExApiKey: '', checksMaxPriceGapBps: 2000,
  });
  const keys = require('../src/checks/keys');
  const service = require('../src/checks/service');
  keys._reset();
  const chain = standIn('base');
  budgets._setProvider(() => chain.provider());
  service._setEvmProvider(() => chain.provider());
  // The checks service's own 0x price for each pool trade (CK2-1), from the stand-in's pools.
  const zeroex = require('../src/trade/zeroex');
  const was0x = zeroex.setTransport(async (path, q) => chain.zeroExPrice(path, q));
  t.after(() => zeroex.setTransport(was0x));
  let signDown = false; // the executor's key can't sign (KMS down)
  let slowPopulate = 0; // ms the executor's transaction takes to prepare (a slow node), or a function giving them
  let populateWaits = 0, signed = 0;
  // A deadline a few seconds off, and a wait that ends just past it: the checks before a slow step have time, and the
  // deadline has passed once that step ends, however fast or slow the machine.
  const soon = () => Date.now() / 1000 + 2;
  const untilPast = notAfter => new Promise(r => setTimeout(r, Math.max(0, notAfter * 1000 + 50 - Date.now())));
  budgets._setExecutor(async () => ({
    address: executor,
    signer: {
      populateTransaction: async c => {
        const ms = typeof slowPopulate === 'function' ? slowPopulate() : slowPopulate;
        if (ms > 0) { populateWaits++; await new Promise(r => setTimeout(r, ms)); }
        return { to: c.to, data: c.data, value: 0n, chainId: 8453, nonce: c.nonce ?? chain.sent.length, gasLimit: 400_000n, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1_000_000n, type: 2 };
      },
      signTransaction: t2 => { if (signDown) throw new Error('KMS: deadline exceeded'); signed++; return exec.signTransaction(t2); },
    },
  }));
  chain.native.set(executor, E18);
  chain.native.set(owner, E18);
  chain.hold(COIN, ethers.ZeroAddress, 0n);
  chain.hold(LONELY, ethers.ZeroAddress, 0n);
  chain.hold(WETH, owner, 0n);
  chain.hold(USDC, owner, 0n);
  chain.pool(COIN, WETH, UNIV2, V2_POOL);
  chain.pool(COIN, WETH, AERO, AERO_POOL);
  chain.hold(WETH, V2_POOL, 50n * E18); // the deeper pool; the wallet bought in Aerodrome's
  chain.hold(WETH, AERO_POOL, 10n * E18);
  chain.buyRate.set(COIN, 1000n); // 1,000 coins per WETH, before the fee

  const dd = require('../src/services/dueDiligence');
  const launches = require('../src/services/launches');
  const prices = require('../src/providers/prices');
  const dexs = require('../src/providers/dexscreener');
  const orig = { quick: dd.quickCheck, forTrade: launches.forTrade, usd: prices.usdPrice, pairs: dexs.pairs };
  t.after(async () => {
    dd.quickCheck = orig.quick; launches.forTrade = orig.forTrade; prices.usdPrice = orig.usd; dexs.pairs = orig.pairs;
    budgets._setProvider(null); budgets._setExecutor(null); service._setEvmProvider(null); keys._reset();
    params.PARAMS.base.chainId = chainId;
    Object.assign(env, saved);
    await db.getPool().end();
  });
  prices.usdPrice = async id => ({ 'coingecko:solana': 150, 'coingecko:ethereum': 3000 })[id] ?? null;
  dd.quickCheck = async () => ({ verdict: 'low', flags: [] });
  launches.forTrade = async () => ({ young: false, risk: 'ok', detail: 'no bundle found (stand-in)' });
  let coinUsd = 3;
  dexs.pairs = async (_c, tokens) => Object.fromEntries(tokens.map(x => [x, { price_usd: coinUsd }]));

  const { rows: [{ id: acct }] } = await db.query(`INSERT INTO accounts (wallet) VALUES ($1) RETURNING id`, [owner]);
  const account = { id: acct, wallet: owner };

  // ── 1. The budget: the calls the wallet sends, naming the executor and the checks service ──
  const d = await budgets.defaults('base', WETH);
  assert.equal(d.quote_symbol, 'WETH');
  assert.equal(d.buy, 0.005, '0.1 SOL at $150 is $15: 0.005 ETH at $3,000');
  assert.equal(d.min_pool, 6.7, '$20,000 of WETH');
  await assert.rejects(budgets.prepare(account, { chain: 'base' }), /Enter a market-cap ceiling \(in WETH\)/);
  const prep = await budgets.prepare(account, { chain: 'base', ceiling: 5000 });
  assert.deepEqual(prep.calls.calls.map(c => c.label), ['Wrap into WETH', 'Approve the budget for WETH', 'Open the budget']);
  const [p] = tx.BUDGETS.decodeFunctionData('openBudget', prep.calls.calls[2].data);
  assert.equal(p.executor.toLowerCase(), executor);
  assert.equal(p.checker.toLowerCase(), checker.address.toLowerCase());
  assert.equal(p.minLiquidity, 67n * E18 / 10n);
  assert.equal(Number(p.maxImpactBps), 500);
  assert.equal(p.perTradeMax, 5n * E18 / 1000n);
  assert.match(prep.disclosure.dex, /Someone with both of RektBull's keys .* could spend your budget, within its limits, in pools they set up.*The most you can lose is still your budget\./);
  assert.match(prep.disclosure.checks_rule, /at most 10% over what that wallet paid.*RektBull's service, not the contract/);
  assert.match(prep.disclosure.contract, /a second key's signature \(RektBull's checks service\) on every buy and sale/);
  assert.match(prep.disclosure.zero_ex, /through 0x instead.*the contract doesn't check pool depth or price impact: before a buy, RektBull's checks service checks them from DexScreener.*summed across all its pairs.*A buy's or a sale's price is checked by the checks service, not the contract: within 1\.5% of its own 0x quote, moments before, and within 20% of DexScreener's price\. Only coins bought through 0x are sold through 0x\. Your limits, the ceiling and the floor are still the contract's/);
  // Opened: its receipt's BudgetOpened, which must be the budget prepared.
  const openHash = '0x' + '1'.repeat(64);
  const opened = [7n, owner, executor, checker.address, WETH, p.perTradeMax, p.periodMax, p.periodSecs, p.maxBuys, p.totalMax, p.maxMcap, p.minLiquidity, p.maxImpactBps, p.validUntil, p.maxLossBps];
  chain.land(openHash, [['BudgetOpened', opened]]);
  assert.equal((await budgets.confirm(account, prep.budget.id, { tx_hash: openHash })).state, 'open');
  chain.setBudget(7n, { owner, validUntil: BigInt(p.validUntil), maxLossBps: 5000, maxImpactBps: 500, maxBuys: 5, executor, periodSecs: 86400, checker: checker.address, quote: WETH, perTradeMax: p.perTradeMax, periodMax: p.periodMax, totalMax: p.totalMax, minLiquidity: p.minLiquidity, maxMcap: p.maxMcap });
  chain.hold(WETH, owner, E18);
  chain.approve(WETH, owner, CONTRACT, E18);
  await db.query(`INSERT INTO followed_wallets (account_id, address, family, auto_copy) VALUES ($1, $2, 'evm', true)`, [acct, FOLLOWED]);

  // A buy's deadline (notAfter: its block's time plus the tracker's two minutes) passing while the handler waits for
  // the buy's receipt: no signal. The database's clock is checked when the row is written, not before the wait.
  {
    const lateTx = '0x' + 'a9'.repeat(32);
    chain.receipts.set(lateTx, { status: 1, logs: [{ address: AERO_POOL, topics: [] }, { address: COIN, topics: [] }] });
    const p = chain.provider();
    const slow = Object.create(p);
    slow.getTransactionReceipt = async (...a) => { await new Promise(r => setTimeout(r, 1200)); return p.getTransactionReceipt(...a); };
    budgets._setProvider(() => slow);
    try {
      assert.equal(await budgets.onFollowedBuy('base', { wallet: FOLLOWED, token: COIN, tx: lateTx, usd: 300, amount_whole: 100 }, { notAfter: Date.now() / 1000 + 0.5 }), null, 'its deadline passed during the wait');
    } finally { budgets._setProvider(() => chain.provider()); }
    assert.equal((await db.query('SELECT count(*)::int AS n FROM dex_copy_signals WHERE tx_hash = $1', [lateTx])).rows[0].n, 0);
  }

  // ── 2. The wallet buys in Aerodrome's pool: copied there (not the deeper v2 pool), signed by the checks service ──
  const leaderTx = '0x' + 'aa'.repeat(32);
  chain.receipts.set(leaderTx, { status: 1, logs: [{ address: AERO_POOL, topics: [] }, { address: COIN, topics: [] }] });
  const s1 = await budgets.onFollowedBuy('base', { wallet: FOLLOWED, token: COIN, tx: leaderTx, usd: 300, amount_whole: 100 }, { notAfter: Date.now() / 1000 + 60 });
  const { rows: [sg] } = await db.query('SELECT * FROM dex_copy_signals WHERE id = $1', [s1]);
  assert.deepEqual(sg.pools.addresses, [AERO_POOL, COIN]);
  assert.equal(Number(sg.usd_per_coin), 3);
  const r1 = await budgets.fireCopy(s1);
  assert.equal(r1.sent, 1, JSON.stringify(r1));
  const buy = tx.BUDGETS.parseTransaction({ data: chain.sent.at(-1).tx.data });
  assert.equal(buy.name, 'buy');
  assert.equal(chain.sent.at(-1).tx.from.toLowerCase(), executor, 'sent by the executor');
  const [id, token, route, amountIn, minOut, deadline, sig] = buy.args;
  assert.deepEqual([id, token.toLowerCase(), Number(route.venue)], [7n, COIN, AERO.venue], 'in the pool the wallet bought in');
  assert.equal(amountIn, 5n * E18 / 1000n);
  const delivered = (amountIn - amountIn / 100n) * 1000n;
  assert.equal(minOut, delivered * 9850n / 10000n, 'the contract\'s own price less half the checks service\'s 3% gap in a pool (CK2-1)');
  // The checks service signed this exact buy: its amount, its least out, at the budget's spend so far (Opus 5.5 audit,
  // OP-1); first a simulation's signature (a least out no trade meets), which priced it.
  const digest = service.evmCheckDigest({ chainId: 84532, contract: CONTRACT, budgetId: 7n, token: COIN, route: AERO, sell: false, amount: amountIn, minOut, seq: 0n, deadline });
  assert.equal(ethers.recoverAddress(digest, sig).toLowerCase(), checker.address.toLowerCase(), 'the checks service\'s signature of this buy');
  const { rows: decisions } = await db.query(`SELECT verdict, side, coin, amount, min_out, checks FROM check_decisions WHERE chain = 'base' ORDER BY id`);
  assert.deepEqual(decisions.map(x => [x.verdict, x.side, x.coin, x.amount, x.min_out]), [['signed', 'buy', COIN, amountIn.toString(), null], ['signed', 'buy', COIN, amountIn.toString(), minOut.toString()]]);
  assert.ok(decisions[0].checks.some(c => c.check === 'simulation'), 'the first only for simulating');
  assert.match(decisions[1].checks.find(c => c.check === 'price').detail, /least out \d+, at DexScreener's price \d+/);
  const { rows: [pos] } = await db.query('SELECT * FROM dex_budget_positions WHERE token = $1', [COIN]);
  assert.deepEqual([pos.route.venue, pos.pool, pos.copy_wallet], [AERO.venue, AERO_POOL, FOLLOWED]);
  assert.match((await db.query('SELECT checks FROM dex_copy_signals WHERE id = $1', [s1])).rows[0].checks.find(c => c.check === 'pool').detail, /Aerodrome, the pool the wallet bought in/);

  // While that buy is still on its way, another copy of the coin isn't made: it would take over the position's copied
  // wallet and buy, and if only the first one landed, its exits would follow the wrong one (#238 review).
  {
    const before = chain.sent.length;
    const again = await budgets.onFollowedBuy('base', { wallet: FOLLOWED, token: COIN, tx: '0x' + 'a9'.repeat(32), usd: 300, amount_whole: 100 }, { notAfter: Date.now() / 1000 + 60 });
    assert.match((await budgets.fireCopy(again)).results[0].skipped, /a buy of this coin for this budget is still on its way/);
    assert.equal(chain.sent.length, before, 'nothing sent');
    const { rows: [kept] } = await db.query('SELECT copy_wallet, copied_tx FROM dex_budget_positions WHERE token = $1', [COIN]);
    assert.deepEqual([kept.copy_wallet, kept.copied_tx], [FOLLOWED, leaderTx], 'the position still follows the buy on its way');
    // The position read back (as the confirmation pass does once an earlier buy of it failed, a no-op having used its
    // nonce) while this buy is still on its way, the chain showing nothing yet: not deleted, which would unlink this
    // buy's record from it, so that its exits wouldn't follow the copied wallet once it landed (#238 review).
    await budgets.syncPosition(pos.id);
    const { rows: still } = await db.query('SELECT state, copy_wallet FROM dex_budget_positions WHERE id = $1', [pos.id]);
    assert.deepEqual(still.map(r => [r.state, r.copy_wallet]), [['open', FOLLOWED]], 'kept while a buy of it is on its way');
    const { rows: [onItsWay] } = await db.query(`SELECT position_id FROM dex_budget_trades WHERE token = $1 AND side = 'buy' AND state = 'sent'`, [COIN]);
    assert.equal(onItsWay.position_id, pos.id, 'that buy still names its position');
    // One recorded but never sent (no relay, and the worker stopped before the usual send): it holds no nonce and is
    // never sent, so it doesn't keep a later copy out, as nextNonce doesn't count it either (#238 review).
    assert.equal(await budgets._buyOnItsWay('base', owner, COIN), true);
    const { rows: [was] } = await db.query(`SELECT id, sent_via, public_at FROM dex_budget_trades WHERE token = $1 AND side = 'buy' AND state = 'sent'`, [COIN]);
    await db.query(`UPDATE dex_budget_trades SET sent_via = 'public', public_at = NULL WHERE id = $1`, [was.id]);
    assert.equal(await budgets._buyOnItsWay('base', owner, COIN), false, 'never sent: not on its way');
    await db.query(`UPDATE dex_budget_trades SET public_at = now() WHERE id = $1`, [was.id]);
    assert.equal(await budgets._buyOnItsWay('base', owner, COIN), true, 'marked as sent the usual way: it may be out');
    await db.query(`UPDATE dex_budget_trades SET sent_via = $2, public_at = $3 WHERE id = $1`, [was.id, was.sent_via, was.public_at]);
  }

  // ── 3. Refusals: far over the wallet's price; a coin with no pool; a budget whose checker isn't the service's ──
  const sent = chain.sent.length;
  await db.query(`UPDATE dex_budget_trades SET state = 'landed'`);
  const s2 = await budgets.onFollowedBuy('base', { wallet: FOLLOWED, token: COIN, tx: '0x' + 'ab'.repeat(32), usd: 100, amount_whole: 100 });
  assert.match((await budgets.fireCopy(s2)).results[0].skipped, /would pay 20\d\.\d% over the copied wallet's price \(the budget allows 10%\)/);
  const s3 = await budgets.onFollowedBuy('base', { wallet: FOLLOWED, token: LONELY, tx: '0x' + 'ac'.repeat(32), usd: 1, amount_whole: 1 });
  assert.match((await budgets.fireCopy(s3)).results[0].skipped, /No pool to buy in: no pool of it with WETH/);
  // A signal fired past its buy's deadline (not_after), when it's taken or once the checks are done: nothing bought.
  const pastDue = await db.query(`INSERT INTO dex_copy_signals (chain, wallet, token, tx_hash, not_after) VALUES ('base', $1, $2, $3, now() - interval '1 second') RETURNING id`, [FOLLOWED, COIN, '0x' + 'b1'.repeat(32)]);
  assert.match((await budgets.fireCopy(pastDue.rows[0].id)).skipped, /The copied buy was over 2 minutes old/, 'past its deadline when taken');
  const adminServices = require('../src/admin/services');
  const realPaused = adminServices.isPaused;
  let pausedWaits = 0, checkedAt = 0;
  adminServices.isPaused = async (...a) => { pausedWaits++; await untilPast(checkedAt); return realPaused.apply(adminServices, a); };
  try {
    checkedAt = soon();
    const slow = await budgets.onFollowedBuy('base', { wallet: FOLLOWED, token: COIN, tx: '0x' + 'b2'.repeat(32), usd: 300, amount_whole: 100 }, { notAfter: checkedAt });
    assert.ok(slow, 'in time when written');
    assert.match((await budgets.fireCopy(slow)).skipped, /The copied buy was over 2 minutes old/, 'its deadline passed while it was checked');
    assert.ok(pausedWaits, 'the checks were slow');
  } finally { adminServices.isPaused = realPaused; }
  // And when it passes while a buy is prepared (a slow simulation): that buy isn't recorded or signed, nor any after it.
  let simWaits = 0, simAt = 0;
  budgets._setProvider(() => {
    const p = chain.provider(), slow = Object.create(p);
    slow.call = async (t, ...r) => { if (String(t.from || '').toLowerCase() === executor) { simWaits++; await untilPast(simAt); } return p.call(t, ...r); };
    return slow;
  });
  try {
    const signedBefore = signed, sentBeforeSim = chain.sent.length, tradesBeforeSim = (await db.query('SELECT count(*)::int AS n FROM dex_budget_trades')).rows[0].n;
    simAt = soon();
    const prep = await budgets.onFollowedBuy('base', { wallet: FOLLOWED, token: COIN, tx: '0x' + 'b3'.repeat(32), usd: 300, amount_whole: 100 }, { notAfter: simAt });
    const r = await budgets.fireCopy(prep);
    assert.match(r.results?.[0]?.skipped || '', /The copied buy was over 2 minutes old/, `its deadline passed while the buy was prepared: ${JSON.stringify(r)}`);
    assert.ok(simWaits, 'the simulation was slow');
    assert.equal(signed, signedBefore, 'nothing signed');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM dex_budget_trades')).rows[0].n, tradesBeforeSim, 'nothing recorded');
    assert.equal(chain.sent.length, sentBeforeSim, 'nothing sent');
  } finally { budgets._setProvider(() => chain.provider()); }
  // And when it passes while the transaction is prepared (a slow node), once signed: neither recorded nor sent.
  const populatedAt = soon(), waitsBefore = populateWaits;
  slowPopulate = () => populatedAt * 1000 + 50 - Date.now();
  try {
    const tradesBefore = (await db.query('SELECT count(*)::int AS n FROM dex_budget_trades')).rows[0].n, sentBefore2 = chain.sent.length;
    const signedLate = await budgets.onFollowedBuy('base', { wallet: FOLLOWED, token: COIN, tx: '0x' + 'b4'.repeat(32), usd: 300, amount_whole: 100 }, { notAfter: populatedAt });
    const r = await budgets.fireCopy(signedLate);
    assert.match(r.results?.[0]?.skipped || '', /The copied buy was over 2 minutes old/, `its deadline passed while the transaction was prepared: ${JSON.stringify(r)}`);
    assert.ok(populateWaits > waitsBefore, 'the node was slow');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM dex_budget_trades')).rows[0].n, tradesBefore, 'not recorded');
    assert.equal(chain.sent.length, sentBefore2, 'not sent');
  } finally { slowPopulate = 0; }
  chain.setBudget(7n, { owner, validUntil: BigInt(p.validUntil), maxLossBps: 5000, maxImpactBps: 500, maxBuys: 5, executor, periodSecs: 86400, checker: '0x' + 'd0'.repeat(20), quote: WETH, perTradeMax: p.perTradeMax, periodMax: p.periodMax, totalMax: p.totalMax, minLiquidity: p.minLiquidity, maxMcap: p.maxMcap });
  // Copying switched off while the coin's checks run (the followers are read alongside them): not bought (#205 review).
  const checksService = require('../src/checks/service');
  const realCoinChecks = checksService.coinChecks, realQuery = db.query;
  // Switched off once the followers' budgets have been read, so the recheck before buying is what stops it (switched
  // off before that read, it would end at "No copy budget follows this wallet", which CI's timing once did).
  let budgetsRead;
  db.query = function (sql, ...rest) {
    const q = realQuery.call(this, sql, ...rest);
    if (/FROM followed_wallets f JOIN dex_budgets/.test(sql)) budgetsRead = q;
    return q;
  };
  checksService.coinChecks = async (...a) => {
    const out = await realCoinChecks.apply(checksService, a);
    assert.ok(budgetsRead, 'the followers\' budgets are read while the checks run');
    await budgetsRead;
    await realQuery.call(db, 'UPDATE followed_wallets SET auto_copy = false WHERE address = $1', [FOLLOWED]);
    return out;
  };
  try {
    const sentBefore = chain.sent.length;
    const off = await budgets.onFollowedBuy('base', { wallet: FOLLOWED, token: COIN, tx: '0x' + 'f3'.repeat(32), usd: 300, amount_whole: 100 });
    const r = await budgets.fireCopy(off);
    assert.match(r.results?.[0]?.skipped || '', /stopped copying this wallet automatically/, JSON.stringify(r));
    assert.equal(chain.sent.length, sentBefore, 'nothing sent');
  } finally {
    checksService.coinChecks = realCoinChecks;
    db.query = realQuery;
    await db.query('UPDATE followed_wallets SET auto_copy = true WHERE address = $1', [FOLLOWED]);
  }
  const s4 = await budgets.onFollowedBuy('base', { wallet: FOLLOWED, token: COIN, tx: '0x' + 'ad'.repeat(32), usd: 300, amount_whole: 100 });
  assert.match((await budgets.fireCopy(s4)).results[0].skipped, /the checks service refused it: the budget doesn't name this service as its checker/);
  assert.equal(chain.sent.length, sent, 'nothing sent');

  // The deadline passes while the buy and its position are being recorded: the record is rolled back, nothing is sent,
  // and the open position is left as it was.
  chain.setBudget(7n, { owner, validUntil: BigInt(p.validUntil), maxLossBps: 5000, maxImpactBps: 500, maxBuys: 5, executor, periodSecs: 86400, checker: checker.address, quote: WETH, perTradeMax: p.perTradeMax, periodMax: p.periodMax, totalMax: p.totalMax, minLiquidity: p.minLiquidity, maxMcap: p.maxMcap });
  const signal = async (h, opts) => {
    chain.receipts.set(h, { status: 1, logs: [{ address: AERO_POOL, topics: [] }, { address: COIN, topics: [] }] });
    return budgets.onFollowedBuy('base', { wallet: FOLLOWED, token: COIN, tx: h, usd: 300, amount_whole: 100 }, opts);
  };
  const tx0 = db.tx, q0 = db.query;
  let recordWaits = 0, recordAt = 0;
  const slowRecord = async (sql, go) => { if (/INSERT INTO dex_budget_trades/.test(typeof sql === 'string' ? sql : sql?.text)) { recordWaits++; await untilPast(recordAt); } return go(); };
  db.query = (sql, params) => slowRecord(sql, () => q0.call(db, sql, params));
  db.tx = fn => tx0.call(db, async c => { c.query = (sql, ...rest) => slowRecord(sql, () => Object.getPrototypeOf(c).query.call(c, sql, ...rest)); try { return await fn(c); } finally { delete c.query; } });
  try {
    const posBefore = (await q0.call(db, 'SELECT * FROM dex_budget_positions WHERE id = $1', [pos.id])).rows[0];
    const tradesBefore = (await q0.call(db, 'SELECT count(*)::int AS n FROM dex_budget_trades')).rows[0].n;
    recordAt = soon();
    const r = await budgets.fireCopy(await signal('0x' + 'b5'.repeat(32), { notAfter: recordAt }));
    assert.match(r.results?.[0]?.skipped || '', /The copied buy was over 2 minutes old/, `its deadline passed while it was recorded: ${JSON.stringify(r)}`);
    assert.ok(recordWaits, 'the record was slow');
    assert.equal((await q0.call(db, 'SELECT count(*)::int AS n FROM dex_budget_trades')).rows[0].n, tradesBefore, 'not recorded');
    assert.deepEqual((await q0.call(db, 'SELECT * FROM dex_budget_positions WHERE id = $1', [pos.id])).rows[0], posBefore, 'the position as it was');
  } finally { db.tx = tx0; db.query = q0; }
  assert.equal(chain.sent.length, sent, 'nothing sent');
  // Every private relay refuses the buy (or doesn't answer) until its deadline has passed: not sent publicly either,
  // and marked failed.
  const privateSend = require('../src/trade/privateSend');
  const posBeforeRelay = (await db.query('SELECT * FROM dex_budget_positions WHERE id = $1', [pos.id])).rows[0];
  let relayAt = 0, relayAsked = 0;
  env.memePrivateSend = { base: ['https://relay.example'] };
  privateSend._setTransport(async () => { relayAsked++; await untilPast(relayAt); return { error: { message: 'refused' } }; });
  try {
    const sentBeforeRelay = chain.sent.length;
    relayAt = soon();
    const r = await budgets.fireCopy(await signal('0x' + 'b6'.repeat(32), { notAfter: relayAt }));
    assert.ok(relayAsked, 'the relay was asked');
    assert.match(r.results?.[0]?.skipped || '', /The copied buy was over 2 minutes old/, `past its deadline once the relays refused it: ${JSON.stringify(r)}`);
    assert.equal(chain.sent.length, sentBeforeRelay, 'not sent publicly');
    const t = (await db.query(`SELECT state, error FROM dex_budget_trades ORDER BY id DESC LIMIT 1`)).rows[0];
    assert.equal(t.state, 'failed');
    assert.match(t.error, /every private relay refused it, and its deadline had passed/);
    await db.query(`UPDATE dex_budget_trades SET error = 'test: out of the way' WHERE id = (SELECT max(id) FROM dex_budget_trades)`);
    // A relay that times out may hold it: kept as sent (its nonce kept), not marked failed, but not sent publicly past
    // its deadline either (confirmTrades puts a no-op at its nonce after the grace period).
    const last = async () => (await db.query(`SELECT id, state, error, noop_due FROM dex_budget_trades ORDER BY id DESC LIMIT 1`)).rows[0];
    relayAt = soon(); relayAsked = 0;
    privateSend._setTransport(async () => { relayAsked++; await untilPast(relayAt); throw Object.assign(new Error('timeout of 5000ms exceeded'), { code: 'ECONNABORTED', request: {} }); });
    const sentBeforeTimeout = chain.sent.length;
    const r2 = await budgets.fireCopy(await signal('0x' + 'b7'.repeat(32), { notAfter: relayAt }));
    assert.ok(relayAsked, `the relay was asked: ${JSON.stringify(r2)}`);
    assert.ok(!r2.results?.[0]?.skipped, `a relay that timed out may hold it: ${JSON.stringify(r2)}`);
    assert.equal(chain.sent.length, sentBeforeTimeout, 'not sent publicly past its deadline');
    assert.equal((await last()).state, 'sent', 'still tracked');
    await db.query(`DELETE FROM dex_budget_trades WHERE id = (SELECT max(id) FROM dex_budget_trades)`); // (out of the way: none was sent, so the next is signed at the same nonce)
    // confirmTrades sends it publicly while the relays are still refusing it: it stays sent.
    relayAt = soon(); relayAsked = 0;
    privateSend._setTransport(async () => { relayAsked++; await db.query(`UPDATE dex_budget_trades SET public_at = now() WHERE id = (SELECT max(id) FROM dex_budget_trades)`); await untilPast(relayAt); return { error: { message: 'refused' } }; });
    const r3 = await budgets.fireCopy(await signal('0x' + 'b8'.repeat(32), { notAfter: relayAt }));
    assert.ok(relayAsked, `the relay was asked: ${JSON.stringify(r3)}`);
    assert.ok(!r3.results?.[0]?.skipped, `already sent publicly: ${JSON.stringify(r3)}`);
    assert.equal((await last()).state, 'sent', 'not marked failed once sent publicly');
    await db.query(`DELETE FROM dex_budget_trades WHERE id = (SELECT max(id) FROM dex_budget_trades)`); // (out of the way: none was sent, so the next is signed at the same nonce)
    // confirmTrades puts a no-op at its nonce while the relays are still refusing it: not marked failed, so its nonce
    // isn't handed to a later trade while that no-op may still land.
    relayAt = soon(); relayAsked = 0;
    privateSend._setTransport(async () => { relayAsked++; await db.query(`UPDATE dex_budget_trades SET noop_tx = '0x' || repeat('ce', 32) WHERE id = (SELECT max(id) FROM dex_budget_trades)`); await untilPast(relayAt); return { error: { message: 'refused' } }; });
    {
      const sentNow = chain.sent.length;
      const r4 = await budgets.fireCopy(await signal('0x' + 'b9'.repeat(32), { notAfter: relayAt }));
      assert.ok(relayAsked, `the relay was asked: ${JSON.stringify(r4)}`);
      assert.equal(chain.sent.length, sentNow, 'not sent publicly past its deadline');
      assert.equal((await last()).state, 'sent', 'not marked failed while a no-op at its nonce is out');
    }
    await db.query(`DELETE FROM dex_budget_trades WHERE id = (SELECT max(id) FROM dex_budget_trades)`); // (out of the way, as above)
    // RektBull's emergency stop comes on while the relays are being asked: read again after them, so the buy isn't sent
    // publicly; every relay refused it, so it's marked failed.
    {
      const stops = require('../src/admin/stops'), admin = { wallet: '0x' + 'ad'.repeat(20), reason: 'test' };
      relayAsked = 0;
      privateSend._setTransport(async () => { relayAsked++; await stops.set('auto_trading', true, admin); return { error: { message: 'refused' } }; });
      const sentNow = chain.sent.length;
      let r5;
      try { r5 = await budgets.fireCopy(await signal('0x' + 'ba'.repeat(32), { notAfter: Date.now() / 1000 + 600 })); } finally { await stops.set('auto_trading', false, admin); }
      assert.ok(relayAsked, `the relay was asked: ${JSON.stringify(r5)}`);
      assert.equal(chain.sent.length, sentNow, 'not sent publicly under the stop');
      const t5 = await last();
      assert.equal(t5.state, 'failed');
      assert.match(t5.error, /every private relay refused it, and RektBull's emergency stop is on/);
      await db.query(`DELETE FROM dex_budget_trades WHERE id = $1`, [t5.id]); // (out of the way, as above)
    }
    // The public send errs after the relays: kept as sent when the node already has it or its nonce is used. Any other
    // error fails it when every relay plainly refused it (so an exit isn't held for 30 minutes behind a nonce nothing
    // holds). After a relay that didn't answer plainly it isn't sent the usual way here at all (the block after these).
    const publicErr = async (relay, error, state, what, hh) => {
      relayAt = soon(); relayAsked = 0;
      privateSend._setTransport(relay);
      // The error as ethers makes it from the node's reply ("already known" becomes "could not coalesce error").
      const rpc = new ethers.JsonRpcProvider('http://127.0.0.1:1', 1, { staticNetwork: true });
      chain.broadcastError = rpc.getRpcError({ method: 'eth_sendRawTransaction', params: ['0x00'], id: 1, jsonrpc: '2.0' }, { id: 1, jsonrpc: '2.0', error: { code: -32000, message: error } });
      rpc.destroy();
      let r; try { r = await budgets.fireCopy(await signal('0x' + hh.repeat(32), { notAfter: Date.now() / 1000 + 60 })); } finally { delete chain.broadcastError; }
      assert.ok(relayAsked, `the relay was asked: ${JSON.stringify(r)}`);
      assert.equal((await last()).state, state, what);
      assert.equal((await last()).noop_due, false, `${what}: no no-op decided (every relay plainly refused it)`);
      await db.query(`DELETE FROM dex_budget_trades WHERE id = (SELECT max(id) FROM dex_budget_trades)`); // (out of the way: the next is the same buy)
    };
    const refuses = async () => { relayAsked++; return { error: { message: 'refused' } }; };
    const timesOut = async () => { relayAsked++; throw Object.assign(new Error('timeout of 5000ms exceeded'), { code: 'ECONNABORTED', request: {} }); };
    await publicErr(refuses, 'nonce too low', 'sent', 'its nonce is used: most likely it landed', 'e1');
    await publicErr(refuses, 'already known', 'sent', 'the node already has it', 'e2');
    // No relay took it but one timed out (it may hold it): not sent the usual way at once, which would show it to the
    // public mempool (#238 review). Kept as sent privately, its nonce kept, for confirmTrades to send the usual way after
    // the grace period (below) or put a no-op in its place.
    {
      relayAsked = 0;
      privateSend._setTransport(timesOut);
      const sentNow = chain.sent.length;
      const r = await budgets.fireCopy(await signal('0x' + 'e3'.repeat(32), { notAfter: Date.now() / 1000 + 60 }));
      assert.ok(relayAsked, `the relay was asked: ${JSON.stringify(r)}`);
      assert.ok(!r.results?.[0]?.skipped, `a relay that timed out may hold it: ${JSON.stringify(r)}`);
      assert.equal(chain.sent.length, sentNow, 'not sent the usual way at once');
      const t3 = (await db.query(`SELECT state, sent_via, public_at, noop_due FROM dex_budget_trades ORDER BY id DESC LIMIT 1`)).rows[0];
      assert.deepEqual([t3.state, t3.sent_via, t3.public_at, t3.noop_due], ['sent', 'private', null, false], 'left to confirmTrades after the grace period');
      await db.query(`DELETE FROM dex_budget_trades WHERE id = (SELECT max(id) FROM dex_budget_trades)`); // (out of the way: the next is the same buy)
    }
    await publicErr(refuses, 'insufficient funds for gas', 'failed', 'nothing may hold it', 'e4');
    // The usual way can't be reached after the relays refused it: a relay or the node may have it. Kept as sent and due
    // a retry (confirmTrades sends it again while it's under 30 minutes old), not failed.
    {
      relayAsked = 0;
      privateSend._setTransport(refuses);
      chain.broadcastError = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8545'), { code: 'ECONNREFUSED' });
      let r; try { r = await budgets.fireCopy(await signal('0x' + 'e6'.repeat(32), { notAfter: Date.now() / 1000 + 60 })); } finally { delete chain.broadcastError; }
      assert.ok(relayAsked, `the relay was asked: ${JSON.stringify(r)}`);
      const t6 = (await db.query(`SELECT state, public_at, public_retry FROM dex_budget_trades ORDER BY id DESC LIMIT 1`)).rows[0];
      assert.ok(t6.state === 'sent' && t6.public_at && t6.public_retry, `kept, due a retry: ${JSON.stringify(t6)}`);
      await db.query(`DELETE FROM dex_budget_trades WHERE id = (SELECT max(id) FROM dex_budget_trades)`); // (out of the way: the next is the same buy)
    }
    // Refused the usual way while a no-op is out at its nonce (confirmTrades put one there meanwhile): not failed, so its
    // nonce isn't handed to a later trade while that no-op may still land.
    {
      relayAsked = 0;
      privateSend._setTransport(async () => { relayAsked++; await db.query(`UPDATE dex_budget_trades SET noop_tx = '0x' || repeat('cf', 32) WHERE id = (SELECT max(id) FROM dex_budget_trades)`); return { error: { message: 'refused' } }; });
      const rpc4 = new ethers.JsonRpcProvider('http://127.0.0.1:1', 1, { staticNetwork: true });
      chain.broadcastError = rpc4.getRpcError({ method: 'eth_sendRawTransaction', params: ['0x00'], id: 1, jsonrpc: '2.0' }, { id: 1, jsonrpc: '2.0', error: { code: -32000, message: 'insufficient funds for gas' } });
      rpc4.destroy();
      let r; try { r = await budgets.fireCopy(await signal('0x' + 'e7'.repeat(32), { notAfter: Date.now() / 1000 + 60 })); } finally { delete chain.broadcastError; }
      assert.ok(relayAsked, `the relay was asked: ${JSON.stringify(r)}`);
      assert.equal((await last()).state, 'sent', 'not failed while a no-op at its nonce is out');
      await db.query(`DELETE FROM dex_budget_trades WHERE id = (SELECT max(id) FROM dex_budget_trades)`); // (out of the way)
    }
    // confirmTrades decided a no-op in its place while the relays were asked (noop_due): not sent the usual way after
    // them, since that no-op may be out at its nonce.
    {
      relayAsked = 0;
      privateSend._setTransport(async () => { relayAsked++; await db.query(`UPDATE dex_budget_trades SET noop_due = true WHERE id = (SELECT max(id) FROM dex_budget_trades)`); return { error: { message: 'refused' } }; });
      const sentNow = chain.sent.length;
      const r = await budgets.fireCopy(await signal('0x' + 'e8'.repeat(32), { notAfter: Date.now() / 1000 + 60 }));
      assert.ok(relayAsked, `the relay was asked: ${JSON.stringify(r)}`);
      assert.equal(chain.sent.length, sentNow, 'not sent the usual way once a no-op is decided in its place');
      const t8 = (await db.query(`SELECT state, public_at, noop_due FROM dex_budget_trades ORDER BY id DESC LIMIT 1`)).rows[0];
      assert.ok(t8.state === 'sent' && !t8.public_at && t8.noop_due, `left to confirmTrades and its no-op: ${JSON.stringify(t8)}`);
      await db.query(`DELETE FROM dex_budget_trades WHERE id = (SELECT max(id) FROM dex_budget_trades)`); // (out of the way)
    }
    // Sent the usual way, and the database write after it fails: not taken for the node's refusal, so not failed.
    {
      relayAsked = 0;
      privateSend._setTransport(refuses);
      const q0 = db.query;
      db.query = function (sql, ...rest) { if (/SET public_retry = false WHERE tx_hash/.test(sql)) { db.query = q0; return Promise.reject(new Error('the database went away')); } return q0.call(this, sql, ...rest); };
      const sentNow = chain.sent.length;
      try { await budgets.fireCopy(await signal('0x' + 'e9'.repeat(32), { notAfter: Date.now() / 1000 + 60 })).catch(() => null); } finally { db.query = q0; }
      assert.ok(relayAsked);
      assert.equal(chain.sent.length, sentNow + 1, 'sent the usual way');
      assert.equal((await last()).state, 'sent', 'sent: a failed write after it doesn\'t fail it');
      await db.query(`DELETE FROM dex_budget_trades WHERE id = (SELECT max(id) FROM dex_budget_trades)`); // (out of the way)
    }
    // confirmTrades sends a privately sent trade the usual way after the grace period: an RPC that can't be reached
    // keeps it sent (the relay may have landed it), to be tried again; the node's refusal fails it; 30 minutes unseen too.
    const { rows: [old] } = await db.query(`SELECT * FROM dex_budget_trades WHERE raw_tx IS NOT NULL ORDER BY id DESC LIMIT 1`);
    const unseen = '0x' + 'ab'.repeat(32);
    await db.query(`UPDATE dex_budget_trades SET state = 'sent', sent_via = 'private', public_at = NULL, not_after = NULL, tx_hash = $2, created_at = now() - interval '20 seconds' WHERE id = $1`, [old.id, unseen]);
    const row = async () => (await db.query(`SELECT state, public_at, public_retry, error FROM dex_budget_trades WHERE id = $1`, [old.id])).rows[0];
    chain.broadcastError = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8545'), { code: 'ECONNREFUSED' });
    // The grace it waits is the one for how it was sent (#238 review: Ethereum's longer grace is only for a relay holding it).
    const ps = require('../src/trade/privateSend'), grace0 = ps.graceMs, graces = [];
    ps.graceMs = (...a) => { graces.push(a); return grace0(...a); };
    try { await budgets.confirmTrades(); } finally { delete chain.broadcastError; ps.graceMs = grace0; }
    assert.deepEqual(graces, [['base', 'private']], 'the grace for a trade sent privately on its chain');
    let tr = await row();
    assert.ok(tr.state === 'sent' && tr.public_at && tr.public_retry, 'kept, still marked as maybe sent the usual way, and due a retry');
    // Its sender, finding every relay refused it past the deadline, doesn't mark it not sent: it may be out there.
    assert.equal((await db.query(`UPDATE dex_budget_trades SET state = 'failed' WHERE id = $1 AND state = 'sent' AND public_at IS NULL`, [old.id])).rowCount, 0);
    // RektBull's emergency stop: a buy due a retry isn't sent again while it's on (a retry is a new send); a sale is, like
    // every exit. In the buy's place, a no-op at its nonce (a relay may still hold the buy), so later trades aren't held.
    const isNoOp = (raw, msg) => {
      const n = ethers.Transaction.from(raw), o = ethers.Transaction.from(old.raw_tx);
      assert.ok(n.to.toLowerCase() === executor && n.value === 0n && n.data === '0x' && n.nonce === o.nonce && n.maxFeePerGas > o.maxFeePerGas && n.maxPriorityFeePerGas > o.maxPriorityFeePerGas, msg);
    };
    const noopOf = async () => (await db.query(`SELECT noop_tx, noop_raw FROM dex_budget_trades WHERE id = $1`, [old.id])).rows[0];
    const stops = require('../src/admin/stops'), admin = { wallet: '0x' + 'ad'.repeat(20), reason: 'test' };
    await stops.set('auto_trading', true, admin);
    try {
      await db.query(`UPDATE dex_budget_trades SET side = 'buy' WHERE id = $1`, [old.id]);
      const sentAtStop = chain.sent.length;
      await budgets.confirmTrades();
      assert.equal(chain.sent.length, sentAtStop + 1, 'one transaction sent under the stop');
      assert.notEqual(chain.sent[sentAtStop].raw, old.raw_tx, 'not the buy');
      isNoOp(chain.sent[sentAtStop].raw, 'a no-op at the buy\'s nonce, with a higher fee');
      const n1 = await noopOf();
      assert.equal(n1.noop_tx, ethers.keccak256(chain.sent[sentAtStop].raw), 'recorded before it\'s sent');
      await budgets.confirmTrades();
      assert.equal(chain.sent.at(-1).raw, n1.noop_raw, 'the same no-op sent again at the next pass, never the buy');
      // Not mined 10 minutes on (fees rose): re-signed at the same nonce with a higher fee, recorded before it's sent, the
      // one it replaces kept (either may be mined). Up to the chain's ceiling (base: 2 gwei by default); past it, the
      // owners are told how many trades wait behind it, and the last one is sent as it is (OPEN_ITEMS 13).
      {
        const fees = raw => { const x = ethers.Transaction.from(raw); return [x.maxFeePerGas, x.maxPriorityFeePerGas]; };
        const stale = () => db.query(`UPDATE dex_budget_trades SET noop_at = now() - interval '11 minutes' WHERE id = $1`, [old.id]);
        const told = [];
        const stuckWas = privateSend.noOpStuck;
        privateSend.noOpStuck = async x => { told.push(x); };
        try {
          await budgets.confirmTrades();
          assert.equal((await noopOf()).noop_tx, n1.noop_tx, 'not yet 10 minutes: the same one');
          let last = n1, raises = 0;
          for (let i = 0; i < 6 && !told.length; i++) {
            await stale();
            const before = chain.sent.length;
            await budgets.confirmTrades();
            const now = (await db.query(`SELECT noop_tx, noop_raw, noop_prev, noop_at FROM dex_budget_trades WHERE id = $1`, [old.id])).rows[0];
            assert.equal(chain.sent.length, before + 1, 'one transaction a pass');
            if (now.noop_tx === last.noop_tx) { assert.equal(chain.sent.at(-1).raw, last.noop_raw, 'at the ceiling: the last one sent again'); break; }
            raises++;
            isNoOp(now.noop_raw, 'still a no-op at the buy\'s nonce');
            assert.equal(chain.sent.at(-1).raw, now.noop_raw, 'the new one sent');
            const [f1, p1] = fees(last.noop_raw), [f2, p2] = fees(now.noop_raw);
            assert.ok(f2 * 100n >= f1 * 110n && p2 * 100n >= p1 * 110n, 'both fees raised at least the 10% a node needs');
            assert.ok(f2 <= 2_000_000_000n, 'never over the ceiling');
            assert.ok(now.noop_prev.includes(last.noop_tx), 'the one it replaced kept');
            last = now;
          }
          assert.ok(raises >= 1, 're-priced at least once');
          assert.equal(told.length, 1, 'the owners told once it can\'t be raised under the ceiling');
          assert.equal(told[0].chain, old.chain);
          assert.equal(Number(told[0].nonce), Number(ethers.Transaction.from(old.raw_tx).nonce));
          assert.match(told[0].error, /ceiling/);
          // Tried again 10 minutes on, not every pass.
          await budgets.confirmTrades();
          assert.equal(told.length, 1, 'not every pass');
          // Any of them may be the one mined: an earlier one landing ends the buy as the last one would.
          const { rows: [r] } = await db.query(`SELECT noop_prev FROM dex_budget_trades WHERE id = $1`, [old.id]);
          chain.receipts.set(r.noop_prev[0], { status: 1, logs: [] });
          await budgets.confirmTrades();
          assert.match((await row()).error || '', /a no-op used its place/, 'an earlier no-op mined: the buy can\'t land');
          chain.receipts.delete(r.noop_prev[0]);
        } finally { privateSend.noOpStuck = stuckWas; }
        await db.query(`UPDATE dex_budget_trades SET state = 'sent', error = NULL, noop_prev = '{}', noop_at = NULL WHERE id = $1`, [old.id]);
      }
      await db.query(`UPDATE dex_budget_trades SET side = 'sell', noop_tx = NULL, noop_raw = NULL WHERE id = $1`, [old.id]);
      const sentAtSale = chain.sent.length;
      await budgets.confirmTrades();
      assert.equal(chain.sent.length, sentAtSale + 1, 'a sale is sent again under the stop');
      assert.equal(chain.sent.at(-1).raw, old.raw_tx, 'the sale itself');
      assert.equal((await row()).public_retry, false);
    } finally {
      await stops.set('auto_trading', false, admin);
      await db.query(`UPDATE dex_budget_trades SET side = $2, public_retry = true WHERE id = $1`, [old.id, old.side]);
    }
    // The stop is read at each retry, not once a pass: one that comes on while the pass waits on a receipt holds the
    // buy too (a no-op in its place). (No deadline here: that would hold it on its own.)
    await db.query(`UPDATE dex_budget_trades SET side = 'buy', not_after = NULL WHERE id = $1`, [old.id]);
    {
      const sentNow = chain.sent.length;
      budgets._setProvider(() => { const p = chain.provider(), q = Object.create(p); q.getTransactionReceipt = async h => { await stops.set('auto_trading', true, admin); return p.getTransactionReceipt(h); }; return q; });
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(() => chain.provider()); await stops.set('auto_trading', false, admin); }
      assert.equal(chain.sent.length, sentNow + 1);
      isNoOp(chain.sent.at(-1).raw, 'the stop came on during the pass: not the buy, a no-op in its place');
    }
    await db.query(`UPDATE dex_budget_trades SET side = $2, noop_tx = NULL, noop_raw = NULL, public_retry = true WHERE id = $1`, [old.id, old.side]);
    // Nor is a copy buy sent again past its own deadline, as its sender keeps to.
    await db.query(`UPDATE dex_budget_trades SET side = 'buy', not_after = now() - interval '1 minute' WHERE id = $1`, [old.id]);
    {
      const sentAtDeadline = chain.sent.length;
      await budgets.confirmTrades();
      assert.equal(chain.sent.length, sentAtDeadline + 1);
      isNoOp(chain.sent.at(-1).raw, 'no copy buy sent again past its deadline: a no-op in its place');
      // Once the no-op has landed, the buy can't: failed, and its position read back (a read that fails doesn't stop
      // the pass: the position is read again later).
      chain.receipts.set((await noopOf()).noop_tx, { status: 1, logs: [] });
      const { rows: [heldPos] } = await db.query(`SELECT id FROM dex_budget_positions ORDER BY id LIMIT 1`);
      assert.ok(heldPos, 'a position to read back');
      await db.query(`UPDATE dex_budget_trades SET position_id = $2 WHERE id = $1`, [old.id, heldPos.id]);
      budgets._setProvider(name => { const q = Object.create(chain.provider(name)); q.call = async () => { throw new Error('the position couldn\'t be read'); }; return q; });
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(() => chain.provider()); await db.query(`UPDATE dex_budget_trades SET position_id = $2 WHERE id = $1`, [old.id, old.position_id]); }
      assert.equal((await row()).state, 'failed');
      assert.match((await row()).error, /a no-op used its place/);
    }
    await db.query(`UPDATE dex_budget_trades SET state = 'sent', error = NULL, side = $2, not_after = NULL, noop_tx = NULL, noop_raw = NULL, public_retry = true WHERE id = $1`, [old.id, old.side]);
    // The first send the usual way is a new send too (the relays may never have taken the trade): a buy isn't sent the
    // usual way at all under the stop, nor a copy buy past its deadline. A no-op at its nonce instead.
    for (const [what, set, stopOn] of [['under the stop', 'not_after = NULL', true], ['past its deadline', `not_after = now() - interval '1 minute'`, false]]) {
      await db.query(`UPDATE dex_budget_trades SET side = 'buy', ${set}, public_at = NULL, public_retry = false WHERE id = $1`, [old.id]);
      if (stopOn) await stops.set('auto_trading', true, admin);
      const sentNow = chain.sent.length;
      try { await budgets.confirmTrades(); } finally { if (stopOn) await stops.set('auto_trading', false, admin); }
      assert.equal(chain.sent.length, sentNow + 1, what);
      isNoOp(chain.sent.at(-1).raw, `never sent the usual way, ${what}: not the buy, a no-op in its place`);
      assert.equal((await row()).public_at, null, 'not marked as maybe sent the usual way');
      await db.query(`UPDATE dex_budget_trades SET noop_tx = NULL, noop_raw = NULL, not_after = NULL WHERE id = $1`, [old.id]);
    }
    // Claimed, the attempt stays due a retry until its outcome is recorded: one cut short (the worker stopped mid-send)
    // is tried again at the next pass, not taken as sent.
    await db.query(`UPDATE dex_budget_trades SET side = $2, public_at = NULL, public_retry = false WHERE id = $1`, [old.id, old.side]);
    {
      let during;
      const sentNow = chain.sent.length;
      budgets._setProvider(name => { const p = (() => chain.provider())(name), q = Object.create(p); q.broadcastTransaction = async raw => { during = await row(); return p.broadcastTransaction(raw); }; return q; });
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(() => chain.provider()); }
      assert.ok(during && during.public_at && during.public_retry === true, 'while it\'s being sent: due a retry, should the worker stop here');
      assert.equal(chain.sent.length, sentNow + 1);
      assert.equal(chain.sent.at(-1).raw, old.raw_tx, 'the trade itself, the first time');
      assert.equal((await row()).public_retry, false, 'sent: no retry');
    }
    // Refused the usual way while the executor's key can't sign (KMS down): the no-op decided in its place is kept
    // (noop_due), and signed and sent at the next pass.
    await db.query(`UPDATE dex_budget_trades SET public_at = NULL, public_retry = false WHERE id = $1`, [old.id]);
    {
      const rpc3 = new ethers.JsonRpcProvider('http://127.0.0.1:1', 1, { staticNetwork: true });
      chain.broadcastError = rpc3.getRpcError({ method: 'eth_sendRawTransaction', params: ['0x00'], id: 1, jsonrpc: '2.0' }, { id: 1, jsonrpc: '2.0', error: { code: -32000, message: 'insufficient funds for gas' } });
      rpc3.destroy();
      signDown = true;
      try { await budgets.confirmTrades(); } finally { delete chain.broadcastError; signDown = false; }
      const k = (await db.query(`SELECT state, noop_tx, noop_due, public_retry FROM dex_budget_trades WHERE id = $1`, [old.id])).rows[0];
      assert.ok(k.state === 'sent' && !k.noop_tx && k.noop_due && !k.public_retry, `refused, no no-op signed yet: kept, the no-op due (${JSON.stringify(k)})`);
      const sentNow = chain.sent.length;
      await budgets.confirmTrades();
      assert.equal(chain.sent.length, sentNow + 1);
      isNoOp(chain.sent.at(-1).raw, 'the no-op at the next pass, not the refused trade sent again');
    }
    await db.query(`UPDATE dex_budget_trades SET noop_tx = NULL, noop_raw = NULL, noop_due = false, public_retry = true WHERE id = $1`, [old.id]);
    // Refused the usual way, and the pass is cut short while it records the no-op in its place: still due a retry (its
    // retry mark is cleared only after the outcome is recorded), not taken as sent with nothing in its place.
    {
      const rpc5 = new ethers.JsonRpcProvider('http://127.0.0.1:1', 1, { staticNetwork: true });
      chain.broadcastError = rpc5.getRpcError({ method: 'eth_sendRawTransaction', params: ['0x00'], id: 1, jsonrpc: '2.0' }, { id: 1, jsonrpc: '2.0', error: { code: -32000, message: 'insufficient funds for gas' } });
      rpc5.destroy();
      const q0 = db.query;
      db.query = function (sql, ...rest) { if (/SET noop_tx = \$2/.test(sql)) return Promise.reject(new Error('the worker stopped')); return q0.call(this, sql, ...rest); };
      try { await budgets.confirmTrades().catch(() => null); } finally { db.query = q0; delete chain.broadcastError; }
      const k = (await db.query(`SELECT state, noop_tx, public_retry FROM dex_budget_trades WHERE id = $1`, [old.id])).rows[0];
      assert.ok(k.state === 'sent' && !k.noop_tx && k.public_retry, `cut short: due a retry at the next pass (${JSON.stringify(k)})`);
    }
    await db.query(`UPDATE dex_budget_trades SET noop_tx = NULL, noop_raw = NULL, noop_due = false, public_retry = true WHERE id = $1`, [old.id]);
    // A receipt read that errs in any way (not only an unreachable RPC) decides nothing: not taken for "not landed", so
    // one past 30 minutes isn't settled (a no-op in its place) on an error.
    await db.query(`UPDATE dex_budget_trades SET created_at = now() - interval '31 minutes' WHERE id = $1`, [old.id]);
    {
      const sentNow = chain.sent.length;
      budgets._setProvider(name => { const q = Object.create(chain.provider(name)); q.getTransactionReceipt = async () => { throw new Error('invalid JSON-RPC response'); }; return q; });
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(() => chain.provider()); }
      assert.equal(chain.sent.length, sentNow, 'nothing sent on a receipt that couldn\'t be read');
      const k = (await db.query(`SELECT state, noop_tx, noop_due FROM dex_budget_trades WHERE id = $1`, [old.id])).rows[0];
      assert.ok(k.state === 'sent' && !k.noop_tx && !k.noop_due, `nothing decided (${JSON.stringify(k)})`);
    }
    await db.query(`UPDATE dex_budget_trades SET created_at = now() - interval '20 seconds' WHERE id = $1`, [old.id]);
    // Its sender decides a no-op in its place after this pass read it (refused after a relay that didn't answer
    // plainly): the pass doesn't send the trade the usual way over that decision; the no-op follows at the next pass.
    {
      const sentNow = chain.sent.length;
      budgets._setProvider(name => {
        const p = chain.provider(name), q = Object.create(p);
        q.getTransactionReceipt = async h => { if (h === unseen) await db.query(`UPDATE dex_budget_trades SET noop_due = true WHERE id = $1`, [old.id]); return p.getTransactionReceipt(h); };
        return q;
      });
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(() => chain.provider()); }
      assert.equal(chain.sent.length, sentNow, 'not sent over a no-op decided meanwhile');
      await budgets.confirmTrades();
      assert.equal(chain.sent.length, sentNow + 1);
      isNoOp(chain.sent.at(-1).raw, 'the no-op at the next pass');
    }
    await db.query(`UPDATE dex_budget_trades SET noop_tx = NULL, noop_raw = NULL, noop_due = false, public_retry = true WHERE id = $1`, [old.id]);
    // A chain whose RPC can't be reached holds up no other: up to 100 trades per chain, and once one of a chain's
    // receipts can't be read, its others wait for the next pass.
    await db.query(
      `INSERT INTO dex_budget_trades (budget_id, chain, side, token, route, amount_in, min_out, reason, tx_hash, state, sent_via)
       SELECT t.budget_id, c.chain, t.side, t.token, t.route, t.amount_in, t.min_out, 'test: one chain down', '0x' || lpad(to_hex(g + c.k), 64, '0'), 'sent', 'public'
         FROM dex_budget_trades t, generate_series(1, 101) g, (VALUES ('bsc', 0), ('base', 1000)) c(chain, k) WHERE t.id = $1 AND (c.chain = 'bsc' OR g = 101)`, [old.id]);
    const asked = { bsc: 0, base: [] };
    const live = () => chain.provider();
    await db.query(`UPDATE dex_budget_trades SET state = 'landed' WHERE id = $1`, [old.id]); // out of this pass
    budgets._setProvider(name => {
      const q = Object.create(live(name));
      q.getTransactionReceipt = async h => {
        if (name === 'bsc') { asked.bsc++; throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8545'), { code: 'ECONNREFUSED' }); }
        asked.base.push(h); return null;
      };
      return q;
    });
    try { await budgets.confirmTrades(); } finally { budgets._setProvider(live); }
    assert.ok(asked.base.includes('0x' + (1101).toString(16).padStart(64, '0')), 'the other chain\'s newest trade is read');
    assert.equal(asked.bsc, 1, 'the chain that can\'t be reached is asked once a pass');
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM dex_budget_trades WHERE reason = 'test: one chain down' AND state = 'sent'`)).rows[0].n, 102, 'none settled');
    await db.query(`DELETE FROM dex_budget_trades WHERE reason = 'test: one chain down'`);
    await db.query(`UPDATE dex_budget_trades SET state = 'sent' WHERE id = $1`, [old.id]);
    const rpc2 = new ethers.JsonRpcProvider('http://127.0.0.1:1', 1, { staticNetwork: true });
    chain.broadcastError = rpc2.getRpcError({ method: 'eth_sendRawTransaction', params: ['0x00'], id: 1, jsonrpc: '2.0' }, { id: 1, jsonrpc: '2.0', error: { code: -32000, message: 'insufficient funds for gas' } });
    rpc2.destroy();
    try { await budgets.confirmTrades(); } finally { delete chain.broadcastError; }
    // Refused the usual way: it can't land from there, but a relay may still hold it, and later trades may be signed
    // above its nonce. Not failed with its nonce a gap: a no-op at it in its place (sent again at each pass), and failed
    // once that lands.
    tr = { ...(await row()), ...(await noopOf()) };
    assert.ok(tr.state === 'sent' && tr.noop_tx, 'the node refused it: a no-op in its place, not failed');
    chain.receipts.delete(tr.noop_tx); // the stand-in chain kept an earlier no-op's receipt: same nonce and fees, same signature
    {
      const sentNow = chain.sent.length;
      await budgets.confirmTrades();
      assert.equal(chain.sent.length, sentNow + 1);
      isNoOp(chain.sent.at(-1).raw, 'the no-op sent again at the next pass, never the trade');
    }
    chain.receipts.set(tr.noop_tx, { status: 1, logs: [] });
    await budgets.confirmTrades();
    assert.match((await row()).error, /a no-op used its place/);
    // Due a retry but past 30 minutes: not sent again (it may be out there). Its nonce isn't left a gap that the
    // executor's later trades would wait behind: a no-op at it, and failed once that lands.
    await db.query(`UPDATE dex_budget_trades SET state = 'sent', error = NULL, noop_tx = NULL, noop_raw = NULL, public_at = now(), public_retry = true, created_at = now() - interval '31 minutes' WHERE id = $1`, [old.id]);
    let sentBefore = chain.sent.length;
    await budgets.confirmTrades();
    assert.equal(chain.sent.length, sentBefore + 1, 'one transaction past 30 minutes');
    isNoOp(chain.sent.at(-1).raw, 'no retry past 30 minutes: a no-op at its nonce');
    assert.equal((await row()).state, 'sent', 'kept until the no-op lands');
    chain.receipts.set((await noopOf()).noop_tx, { status: 1, logs: [] });
    await budgets.confirmTrades();
    assert.match((await row()).error, /a no-op used its place/);
    // After 2 hours with nothing landed: a no-op that was signed could still land, so while the account's mined count
    // isn't past the trade's nonce, it stays sent (its nonce held); once it is, failed as it is.
    await db.query(`UPDATE dex_budget_trades SET state = 'sent', error = NULL, noop_tx = '0x' || repeat('cd', 32), created_at = now() - interval '121 minutes' WHERE id = $1`, [old.id]);
    {
      const base2 = () => chain.provider();
      const mined = n => budgets._setProvider(name => { const q = Object.create(base2(name)); q.getTransactionCount = async () => n; return q; });
      const at = Number(ethers.Transaction.from(old.raw_tx).nonce);
      mined(at);
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(base2); }
      assert.equal((await row()).state, 'sent', 'its no-op could still land: kept, its nonce held');
      // The count can't be read (the node replies with an error): that chain waits for the next pass, and the pass
      // finishes (the trade service's later steps aren't skipped).
      budgets._setProvider(name => { const q = Object.create(base2(name)); q.getTransactionCount = async () => { throw Object.assign(new Error('could not coalesce error'), { error: { code: -32603, message: 'internal error' } }); }; return q; });
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(base2); }
      assert.equal((await row()).state, 'sent', 'nothing decided on a count that couldn\'t be read');
      // The count is past its nonce, but the trade itself landed between the two reads: not failed (the next pass
      // reads its receipt).
      {
        let reads = 0;
        budgets._setProvider(name => {
          const q = Object.create(base2(name));
          q.getTransactionCount = async () => at + 1;
          q.getTransactionReceipt = async h => (h === unseen ? (reads++ ? { status: 1, logs: [] } : null) : base2(name).getTransactionReceipt(h));
          return q;
        });
        try { await budgets.confirmTrades(); } finally { budgets._setProvider(base2); }
        assert.equal(reads, 2, 'read again before failing it');
        assert.equal((await row()).state, 'sent', 'landed between the reads: not failed');
      }
      mined(at + 1);
      sentBefore = chain.sent.length;
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(base2); }
    }
    assert.equal(chain.sent.length, sentBefore, 'nothing sent after 2 hours');
    assert.match((await row()).error, /wasn't seen onchain within 30 minutes/);
    // After 2 hours with no no-op ever signed (KMS down all that time, or no pass ran): not failed while its nonce is
    // unused, since later trades (exits included) may already be queued behind it. Kept, with a no-op at its nonce once
    // one can be signed; failed only once the account's mined count is past it.
    await db.query(`UPDATE dex_budget_trades SET state = 'sent', error = NULL, noop_tx = NULL, noop_raw = NULL, noop_due = false, public_retry = false, created_at = now() - interval '121 minutes' WHERE id = $1`, [old.id]);
    {
      const base2 = () => chain.provider();
      const mined = n => budgets._setProvider(name => { const q = Object.create(base2(name)); q.getTransactionCount = async () => n; return q; });
      const at = Number(ethers.Transaction.from(old.raw_tx).nonce);
      mined(at);
      signDown = true;
      try { await budgets.confirmTrades(); } finally { signDown = false; budgets._setProvider(base2); }
      let r = (await db.query(`SELECT state, noop_tx, noop_raw, noop_due FROM dex_budget_trades WHERE id = $1`, [old.id])).rows[0];
      assert.ok(r.state === 'sent' && !r.noop_tx && r.noop_due, `KMS down past 2 hours: kept, its nonce held, a no-op still due: ${JSON.stringify(r)}`);
      mined(at);
      const mark = chain.sent.length;
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(base2); }
      r = (await db.query(`SELECT state, noop_tx, noop_raw FROM dex_budget_trades WHERE id = $1`, [old.id])).rows[0];
      assert.ok(r.state === 'sent' && r.noop_tx && chain.sent.slice(mark).some(x => x.raw === r.noop_raw), 'signed and sent once KMS is back');
      chain.receipts.delete(r.noop_tx); // (the same bytes as the no-op landed above: not this time)
      mined(at + 1);
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(base2); }
    }
    assert.match((await row()).error, /wasn't seen onchain within 30 minutes/, 'failed once its nonce is used');
    await db.query(`UPDATE dex_budget_trades SET noop_due = false WHERE id = $1`, [old.id]);
    // A no-op is only ever signed by the account that signed the trade: with another executor now, none, failed as it is.
    await db.query(`UPDATE dex_budget_trades SET state = 'sent', error = NULL, noop_tx = NULL, noop_raw = NULL, created_at = now() - interval '31 minutes' WHERE id = $1`, [old.id]);
    const raw0 = old.raw_tx;
    {
      const o = ethers.Transaction.from(raw0);
      old.raw_tx = await ethers.Wallet.createRandom().signTransaction({ to: o.to, data: o.data, value: o.value, nonce: o.nonce, chainId: o.chainId, gasLimit: o.gasLimit, maxFeePerGas: o.maxFeePerGas, maxPriorityFeePerGas: o.maxPriorityFeePerGas, type: 2 });
    }
    await db.query(`UPDATE dex_budget_trades SET raw_tx = $2 WHERE id = $1`, [old.id, old.raw_tx]);
    sentBefore = chain.sent.length;
    await budgets.confirmTrades();
    assert.equal(chain.sent.length, sentBefore, 'no no-op from another account');
    assert.match((await row()).error, /wasn't seen onchain within 30 minutes/);
    // The same past 2 hours with a no-op decided and its nonce unused: failed as it is (that nonce isn't this account's).
    await db.query(`UPDATE dex_budget_trades SET state = 'sent', error = NULL, noop_due = true, created_at = now() - interval '121 minutes' WHERE id = $1`, [old.id]);
    {
      const base2 = () => chain.provider();
      budgets._setProvider(name => { const q = Object.create(base2(name)); q.getTransactionCount = async () => Number(ethers.Transaction.from(old.raw_tx).nonce); return q; });
      sentBefore = chain.sent.length;
      try { await budgets.confirmTrades(); } finally { budgets._setProvider(base2); }
    }
    assert.equal(chain.sent.length, sentBefore, 'no no-op from another account, past 2 hours either');
    assert.match((await row()).error, /wasn't seen onchain within 30 minutes/);
    await db.query(`UPDATE dex_budget_trades SET noop_due = false WHERE id = $1`, [old.id]);
    // Nor is one held by the stop or its deadline left sent: with no no-op possible, failed.
    await db.query(`UPDATE dex_budget_trades SET state = 'sent', error = NULL, side = 'buy', not_after = now() - interval '1 minute', public_at = NULL, public_retry = false, created_at = now() - interval '20 seconds' WHERE id = $1`, [old.id]);
    sentBefore = chain.sent.length;
    await budgets.confirmTrades();
    assert.equal(chain.sent.length, sentBefore, 'neither the buy nor a no-op');
    assert.match((await row()).error, /no no-op can be signed in its place/);
    await db.query(`UPDATE dex_budget_trades SET side = $2, not_after = NULL, public_at = now() WHERE id = $1`, [old.id, old.side]);
    old.raw_tx = raw0;
    await db.query(`UPDATE dex_budget_trades SET raw_tx = $2, noop_tx = NULL, noop_raw = NULL WHERE id = $1`, [old.id, raw0]);
    // The executor's key can't sign for now (KMS down): not final. Kept as sent, its nonce not left a gap, and the
    // no-op signed and sent at the next pass once it can.
    await db.query(`UPDATE dex_budget_trades SET state = 'sent', error = NULL, created_at = now() - interval '31 minutes' WHERE id = $1`, [old.id]);
    sentBefore = chain.sent.length;
    signDown = true;
    try { await budgets.confirmTrades(); } finally { signDown = false; }
    assert.equal(chain.sent.length, sentBefore, 'nothing signed while KMS is down');
    tr = await row();
    assert.ok(tr.state === 'sent' && !tr.noop_tx, 'kept for the next pass, not failed');
    assert.equal((await db.query(`SELECT noop_due FROM dex_budget_trades WHERE id = $1`, [old.id])).rows[0].noop_due, true, 'the no-op kept as decided');
    await budgets.confirmTrades();
    assert.equal(chain.sent.length, sentBefore + 1);
    isNoOp(chain.sent.at(-1).raw, 'the no-op once the key can sign');
    await db.query(`UPDATE dex_budget_trades SET noop_tx = NULL, noop_raw = NULL, noop_due = false WHERE id = $1`, [old.id]);
    // A trade a previous executor signed (still followed after a change of key) holds that account's nonce, not this
    // one's: never counted for this one's next trade, which would wait above a gap nothing fills. Its own still count.
    {
      const theirs = await ethers.Wallet.createRandom().signTransaction({ to: executor, value: 0n, nonce: 900, chainId: 8453, gasLimit: 21_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, type: 2 });
      const q = { getTransactionCount: async () => 5 };
      await db.query(`UPDATE dex_budget_trades SET nonce = 900, raw_tx = $2 WHERE id = $1`, [old.id, theirs]);
      assert.ok(await budgets.nextNonce(old.chain, executor, q) < 900, 'another account\'s nonce not counted');
      await db.query(`UPDATE dex_budget_trades SET raw_tx = $2 WHERE id = $1`, [old.id, raw0]);
      assert.equal(await budgets.nextNonce(old.chain, executor, q), 901, 'its own counted');
      await db.query(`UPDATE dex_budget_trades SET nonce = $2 WHERE id = $1`, [old.id, old.nonce]);
    }
    // A receipt that can't be read decides nothing: kept as sent, even past 30 minutes.
    await db.query(`UPDATE dex_budget_trades SET state = 'sent', error = NULL, public_retry = false WHERE id = $1`, [old.id]);
    const base = () => chain.provider();
    budgets._setProvider(name => { const q = Object.create(base(name)); q.getTransactionReceipt = async () => { throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8545'), { code: 'ECONNREFUSED' }); }; return q; });
    try { await budgets.confirmTrades(); } finally { budgets._setProvider(base); }
    assert.equal((await row()).state, 'sent', 'an unreadable receipt isn\'t "not seen"');
    // Never sent the usual way, and the pass is late: one attempt first, however late.
    await db.query(`UPDATE dex_budget_trades SET state = 'sent', public_at = NULL, public_retry = false, created_at = now() - interval '31 minutes' WHERE id = $1`, [old.id]);
    chain.broadcastError = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8545'), { code: 'ECONNREFUSED' });
    try { await budgets.confirmTrades(); } finally { delete chain.broadcastError; }
    tr = await row();
    assert.ok(tr.state === 'sent' && tr.public_at && !tr.public_retry, 'however late the pass, one attempt the usual way first, and no retry after it');
    sentBefore = chain.sent.length;
    await budgets.confirmTrades();
    assert.equal(chain.sent.length, sentBefore + 1);
    isNoOp(chain.sent.at(-1).raw, 'not sent again past 30 minutes: a no-op at its nonce');
    assert.equal((await row()).state, 'sent', 'an outage doesn\'t fail it while its nonce may be unused');
    await db.query(`UPDATE dex_budget_trades SET tx_hash = $2, created_at = $3, sent_via = $4, public_at = $5, error = 'test: out of the way' WHERE id = $1`, [old.id, old.tx_hash, old.created_at, old.sent_via, old.public_at]);
    // The relays turned off (the usual way only), with a trade sent privately before still out at a later nonce (or
    // its no-op): the next trade's nonce still comes after it, though the node's own pending count can't see it.
    {
      env.memePrivateSend = {};
      await db.query(
        `INSERT INTO dex_budget_trades (budget_id, chain, side, token, route, amount_in, min_out, reason, tx_hash, state, sent_via, nonce, raw_tx, error)
         SELECT budget_id, chain, side, token, route, amount_in, min_out, reason, '0x' || repeat('5a', 32), 'sent', 'private', 60, raw_tx, 'test: out of the way' FROM dex_budget_trades WHERE id = $1`, [old.id]);
      const sentNow = chain.sent.length;
      const r = await budgets.fireCopy(await signal('0x' + 'ea'.repeat(32), { notAfter: Date.now() / 1000 + 60 }));
      assert.equal(chain.sent.length, sentNow + 1, `sent the usual way: ${JSON.stringify(r)}`);
      assert.equal(Number(ethers.Transaction.from(chain.sent.at(-1).raw).nonce), 61, 'after the private trade still out there');
      await db.query(`UPDATE dex_budget_trades SET error = 'test: out of the way' WHERE id = (SELECT max(id) FROM dex_budget_trades)`);
      await db.query(`UPDATE dex_budget_trades SET state = 'failed' WHERE error = 'test: out of the way'`);
      // One recorded to be sent the usual way but never broadcast (its sender stopped): its nonce is left to the next
      // trade, which the node counts as free, rather than held as a gap.
      const free = Number(await chain.provider('base').getTransactionCount(executor, 'pending'));
      await db.query(
        `INSERT INTO dex_budget_trades (budget_id, chain, side, token, route, amount_in, min_out, reason, tx_hash, state, sent_via, nonce, raw_tx, error)
         SELECT budget_id, chain, side, token, route, amount_in, min_out, reason, '0x' || repeat('5b', 32), 'sent', 'public', $2, raw_tx, 'test: out of the way' FROM dex_budget_trades WHERE id = $1`, [old.id, free]);
      const r2 = await budgets.fireCopy(await signal('0x' + 'eb'.repeat(32), { notAfter: Date.now() / 1000 + 60 }));
      assert.equal(chain.sent.length, sentNow + 2, `sent: ${JSON.stringify(r2)}`);
      assert.equal(Number(ethers.Transaction.from(chain.sent.at(-1).raw).nonce), free, 'at the nonce the node counts as free');
      {
        const m = (await db.query(`SELECT public_at, public_retry FROM dex_budget_trades WHERE id = (SELECT max(id) FROM dex_budget_trades)`)).rows[0];
        assert.ok(m.public_at && !m.public_retry, 'marked as sent the usual way before it was, and its outcome recorded after');
      }
      await db.query(`UPDATE dex_budget_trades SET error = 'test: out of the way' WHERE id = (SELECT max(id) FROM dex_budget_trades)`);
      await db.query(`UPDATE dex_budget_trades SET state = 'failed' WHERE error = 'test: out of the way'`);
      // One sent the usual way that the node holds behind a gap (queued, so not in its pending count): its nonce is
      // kept, and the next trade comes after it.
      const queued = Number(await chain.provider('base').getTransactionCount(executor, 'pending')) + 5;
      await db.query(
        `INSERT INTO dex_budget_trades (budget_id, chain, side, token, route, amount_in, min_out, reason, tx_hash, state, sent_via, nonce, raw_tx, public_at, error)
         SELECT budget_id, chain, side, token, route, amount_in, min_out, reason, '0x' || repeat('5c', 32), 'sent', 'public', $2, raw_tx, now(), 'test: out of the way' FROM dex_budget_trades WHERE id = $1`, [old.id, queued]);
      const r3 = await budgets.fireCopy(await signal('0x' + 'ec'.repeat(32), { notAfter: Date.now() / 1000 + 60 }));
      assert.equal(chain.sent.length, sentNow + 3, `sent: ${JSON.stringify(r3)}`);
      assert.equal(Number(ethers.Transaction.from(chain.sent.at(-1).raw).nonce), queued + 1, 'after the one the node holds behind a gap');
      const r3id = (await db.query(`SELECT max(id) AS id FROM dex_budget_trades`)).rows[0].id;
      await db.query(`UPDATE dex_budget_trades SET error = 'test: out of the way' WHERE id = (SELECT max(id) FROM dex_budget_trades)`);
      await db.query(`UPDATE dex_budget_trades SET state = 'failed' WHERE error = 'test: out of the way'`);
      // One sent the usual way whose send was cut short (the RPC unreachable, or the worker stopped after marking it):
      // kept, due a retry, and sent by the confirmation pass; past its deadline, a buy gets a no-op at its nonce instead.
      chain.broadcastError = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8545'), { code: 'ECONNREFUSED' });
      let r4;
      try { r4 = await budgets.fireCopy(await signal('0x' + 'ed'.repeat(32), { notAfter: Date.now() / 1000 + 60 })); } finally { delete chain.broadcastError; }
      const cut = (await db.query(`SELECT * FROM dex_budget_trades WHERE id = (SELECT max(id) FROM dex_budget_trades)`)).rows[0];
      assert.ok(cut.state === 'sent' && cut.sent_via === 'public' && cut.public_at && cut.public_retry, `kept, due a retry: ${JSON.stringify(r4)}`);
      await db.query(`UPDATE dex_budget_trades SET created_at = now() - interval '1 minute' WHERE id = $1`, [cut.id]);
      let mark = chain.sent.length;
      await budgets.confirmTrades();
      assert.ok(chain.sent.slice(mark).some(x => x.raw === cut.raw_tx), 'sent by the confirmation pass');
      assert.equal((await db.query(`SELECT public_retry FROM dex_budget_trades WHERE id = $1`, [cut.id])).rows[0].public_retry, false, 'and its outcome recorded');
      await db.query(`UPDATE dex_budget_trades SET public_retry = true, not_after = now() - interval '1 second' WHERE id = $1`, [cut.id]);
      mark = chain.sent.length;
      await budgets.confirmTrades();
      let nr = (await db.query(`SELECT state, noop_tx, noop_raw FROM dex_budget_trades WHERE id = $1`, [cut.id])).rows[0];
      assert.ok(!chain.sent.slice(mark).some(x => x.raw === cut.raw_tx), 'the buy isn\'t sent past its deadline');
      assert.ok(nr.state === 'sent' && nr.noop_tx && chain.sent.slice(mark).some(x => x.raw === nr.noop_raw), 'a no-op at its nonce in its place');
      {
        const n = ethers.Transaction.from(nr.noop_raw), o = ethers.Transaction.from(cut.raw_tx);
        assert.ok(n.to.toLowerCase() === o.from.toLowerCase() && n.value === 0n && n.data === '0x' && n.nonce === o.nonce, 'a transfer to itself at the trade\'s nonce');
      }
      await db.query(`UPDATE dex_budget_trades SET state = 'failed', error = 'test: out of the way' WHERE id = $1`, [cut.id]);
      // One sent the usual way and not seen in 30 minutes may be held behind a gap: a no-op at its nonce, not failed.
      await db.query(
        `INSERT INTO dex_budget_trades (budget_id, chain, side, token, route, amount_in, min_out, reason, tx_hash, state, sent_via, nonce, raw_tx, public_at, created_at, error)
         SELECT budget_id, chain, side, token, route, amount_in, min_out, reason, '0x' || repeat('5d', 32), 'sent', 'public', nonce, raw_tx, now(), now() - interval '31 minutes', 'test: out of the way' FROM dex_budget_trades WHERE id = $1`, [r3id]);
      await budgets.confirmTrades();
      nr = (await db.query(`SELECT state, noop_tx FROM dex_budget_trades WHERE tx_hash = $1`, ['0x' + '5d'.repeat(32)])).rows[0];
      assert.ok(nr.state === 'sent' && nr.noop_tx, `kept, with a no-op at its nonce: ${JSON.stringify(nr)}`);
      await db.query(`UPDATE dex_budget_trades SET state = 'failed' WHERE error = 'test: out of the way'`);
    }
  } finally {
    env.memePrivateSend = {};
    privateSend._setTransport(async () => { throw new Error('no relay in this test'); });
  }
  // (The position as it was, for what follows.)
  await db.query(`DELETE FROM dex_budget_trades WHERE error = 'test: out of the way'`);
  await db.query(`DELETE FROM dex_budget_positions WHERE id = $1 OR (chain = $2 AND owner = $3 AND token = $4)`, [pos.id, posBeforeRelay.chain, posBeforeRelay.owner, posBeforeRelay.token]);
  await db.query(`INSERT INTO dex_budget_positions SELECT * FROM json_populate_record(NULL::dex_budget_positions, $1)`, [JSON.stringify(posBeforeRelay)]);

  // The wallet it copies sells while a copy of its earlier buy is prepared: the sale reaches the position, and the
  // buy's own write of it doesn't clear it.
  const tradeRow = (txh, side, block) => db.query(`INSERT INTO wallet_trades (chain, wallet, tx_hash, block, side, token) VALUES ('base', $1, $2, $3, $4, $5)`, [FOLLOWED, txh, block, side, COIN]);
  await tradeRow('0x' + 'c1'.repeat(32), 'buy', 900);
  slowPopulate = 1200;
  let soldMidway;
  try {
    const firing = budgets.fireCopy(await signal('0x' + 'c1'.repeat(32)));
    await new Promise(r => setTimeout(r, 600)); // the buy's transaction is being prepared
    await tradeRow('0x' + 'c2'.repeat(32), 'sell', 901);
    soldMidway = await budgets.copySellSignal('base', FOLLOWED, COIN);
    const r = await firing;
    assert.equal(r.sent, 1, JSON.stringify(r));
  } finally { slowPopulate = 0; }
  assert.equal(soldMidway, 1, 'the sale reached the open position');
  assert.match((await db.query('SELECT sell_requested FROM dex_budget_positions WHERE id = $1', [pos.id])).rows[0].sell_requested || '', /sold/, 'and the buy\'s write of the position kept it');
  // A buy the wallet has sold since (recorded after it) isn't copied at all.
  await db.query(`UPDATE dex_budget_positions SET sell_requested = NULL WHERE id = $1`, [pos.id]);
  const soldFirst = await signal('0x' + 'c1'.repeat(31) + 'c3');
  await tradeRow('0x' + 'c1'.repeat(31) + 'c3', 'buy', 902);
  await tradeRow('0x' + 'c4'.repeat(32), 'sell', 903);
  const sentBeforeSold = chain.sent.length;
  assert.match((await budgets.fireCopy(soldFirst)).skipped, /has sold the coin since/);
  assert.equal(chain.sent.length, sentBeforeSold, 'nothing sent');
  // By block, not by when each was recorded: a sale in the buy's own block, recorded before it, still counts (two trades
  // in one block can't be ordered)...
  const sameBlock = await signal('0x' + 'c5'.repeat(32));
  await tradeRow('0x' + 'c6'.repeat(32), 'sell', 910);
  await tradeRow('0x' + 'c5'.repeat(32), 'buy', 910);
  assert.match((await budgets.fireCopy(sameBlock)).skipped || '', /has sold the coin since/, 'a sale in the same block counts');
  assert.equal(chain.sent.length, sentBeforeSold, 'nothing sent');
  // ...and one from an earlier block, recorded after the buy (its receipt read late), doesn't stop the copy.
  const laterBuy = await signal('0x' + 'c7'.repeat(32));
  await tradeRow('0x' + 'c7'.repeat(32), 'buy', 920);
  await tradeRow('0x' + 'c8'.repeat(32), 'sell', 919);
  await db.query(`UPDATE dex_budget_trades SET state = 'landed' WHERE state = 'sent' AND side = 'buy'`); // the copy before it landed (one copy of a coin at a time)
  const copied = await budgets.fireCopy(laterBuy);
  assert.equal(copied.sent, 1, `an earlier sale recorded late: copied (${JSON.stringify(copied)})`);
  assert.equal((await db.query('SELECT sell_requested FROM dex_budget_positions WHERE id = $1', [pos.id])).rows[0].sell_requested, null, 'and no sale requested');
  // The position keeps the copied buy, so a later sale by its wallet is found on every pass, even if the moment it was
  // recorded was missed (a restart between the buy's commit and its check, say): not the earlier sale, the later one.
  assert.equal((await db.query('SELECT copied_tx FROM dex_budget_positions WHERE id = $1', [pos.id])).rows[0].copied_tx, '0x' + 'c7'.repeat(32));
  assert.equal(await budgets.missedSales(), 0, 'not the earlier sale');
  await tradeRow('0x' + 'cb'.repeat(32), 'sell', 921);
  assert.equal(await budgets.missedSales(), 1, 'a later one');
  const swept = (await db.query('SELECT sell_requested, next_attempt_at FROM dex_budget_positions WHERE id = $1', [pos.id])).rows[0];
  assert.match(swept.sell_requested || '', /sold/, 'requested');
  assert.equal(swept.next_attempt_at, null, 'to be tried now');
  assert.equal(await budgets.missedSales(), 0, 'once');
  await db.query(`UPDATE dex_budget_positions SET sell_requested = NULL WHERE id = $1`, [pos.id]);
  assert.equal(Number((await db.query('SELECT copied_block FROM dex_budget_positions WHERE id = $1', [pos.id])).rows[0].copied_block), 920, 'the copied buy\'s block, kept');
  // A newer copy recorded on the position between the sweep's read and its write is judged by its own buy: the sale in
  // block 921 came before it, so it isn't sold for that.
  await tradeRow('0x' + 'cf'.repeat(32), 'buy', 950);
  const qSweep = db.query;
  let raced = 0, sweptRaced;
  db.query = async (sql, params) => {
    if (!raced && /^\s*UPDATE dex_budget_positions p?\s*SET sell_requested/.test(typeof sql === 'string' ? sql : '')) {
      raced++;
      await qSweep.call(db, `UPDATE dex_budget_positions SET copied_tx = $2, copied_block = 950 WHERE id = $1`, [pos.id, '0x' + 'cf'.repeat(32)]);
    }
    return qSweep.call(db, sql, params);
  };
  try { sweptRaced = await budgets.missedSales(); } finally { db.query = qSweep; }
  assert.ok(raced, 'the newer copy came in before the sweep wrote');
  assert.equal(sweptRaced, 0, 'not sold for a sale before its buy');
  assert.equal((await db.query('SELECT sell_requested FROM dex_budget_positions WHERE id = $1', [pos.id])).rows[0].sell_requested, null);
  await db.query(`UPDATE dex_budget_positions SET copied_tx = $2, copied_block = 920 WHERE id = $1`, [pos.id, '0x' + 'c7'.repeat(32)]);
  // The copied buy's own record goes after 35 days (retention), and the copy can be open longer: its later sale is still
  // found, by the block kept with the position.
  await db.query(`DELETE FROM wallet_trades WHERE chain = 'base' AND tx_hash = $1`, ['0x' + 'c7'.repeat(32)]);
  assert.equal(await budgets.missedSales(), 1, 'found without the buy\'s own record');
  await db.query(`UPDATE dex_budget_positions SET sell_requested = NULL WHERE id = $1`, [pos.id]);
  // Another followed wallet's buy, copied into the same position, doesn't drop a sale already requested for the first.
  const OTHER = '0x' + 'cd'.repeat(20);
  await db.query(`INSERT INTO followed_wallets (account_id, address, family, auto_copy) VALUES ($1, $2, 'evm', true)`, [acct, OTHER]);
  const posBeforeOther = (await db.query('SELECT * FROM dex_budget_positions WHERE id = $1', [pos.id])).rows[0];
  await db.query(`UPDATE dex_budget_positions SET sell_requested = 'the wallet it copied (0xcccc…cccc) sold' WHERE id = $1`, [pos.id]);
  chain.receipts.set('0x' + 'd1'.repeat(32), { status: 1, logs: [{ address: AERO_POOL, topics: [] }, { address: COIN, topics: [] }] });
  const otherSig = await budgets.onFollowedBuy('base', { wallet: OTHER, token: COIN, tx: '0x' + 'd1'.repeat(32), usd: 300, amount_whole: 100 });
  await db.query(`INSERT INTO wallet_trades (chain, wallet, tx_hash, block, side, token) VALUES ('base', $1, $2, 960, 'buy', $3)`, [OTHER, '0x' + 'd1'.repeat(32), COIN]);
  await db.query(`UPDATE dex_budget_trades SET state = 'landed' WHERE state = 'sent' AND side = 'buy'`); // the copy before it landed (one copy of a coin at a time)
  const otherR = await budgets.fireCopy(otherSig);
  assert.equal(otherR.sent, 1, JSON.stringify(otherR));
  const afterOther = (await db.query('SELECT copy_wallet, sell_requested FROM dex_budget_positions WHERE id = $1', [pos.id])).rows[0];
  assert.equal(afterOther.copy_wallet, OTHER);
  assert.equal(afterOther.sell_requested, 'the wallet it copied (0xcccc…cccc) sold', 'the first wallet\'s sale still requested');
  await db.query(`DELETE FROM followed_wallets WHERE address = $1`, [OTHER]);
  await db.query(`DELETE FROM dex_budget_positions WHERE id = $1`, [pos.id]);
  await db.query(`INSERT INTO dex_budget_positions SELECT * FROM json_populate_record(NULL::dex_budget_positions, $1)`, [JSON.stringify(posBeforeOther)]);
  // A sale recorded while the buy and its position are committed: the sale's own signal finds no open position yet (this
  // one is reopened by that commit), and the position's write didn't see the sale; it's requested just after the commit.
  const held = (await db.query('SELECT cost, amount, opened_at FROM dex_budget_positions WHERE id = $1', [pos.id])).rows[0];
  await db.query(`UPDATE dex_budget_positions SET state = 'closed' WHERE id = $1`, [pos.id]);
  const duringCommit = await signal('0x' + 'c9'.repeat(32));
  await tradeRow('0x' + 'c9'.repeat(32), 'buy', 930);
  const txBefore = db.tx;
  let signalled = null;
  db.tx = fn => txBefore.call(db, async c => {
    const r = await fn(c);
    if (signalled === null) { await tradeRow('0x' + 'ca'.repeat(32), 'sell', 931); signalled = await budgets.copySellSignal('base', FOLLOWED, COIN); }
    return r;
  });
  let duringR;
  try { duringR = await budgets.fireCopy(duringCommit); } finally { db.tx = txBefore; }
  assert.equal(duringR.sent, 1, JSON.stringify(duringR));
  assert.equal(signalled, 0, 'the sale\'s signal found no open position');
  const after = (await db.query('SELECT state, sell_requested, next_attempt_at FROM dex_budget_positions WHERE id = $1', [pos.id])).rows[0];
  assert.equal(after.state, 'open');
  assert.match(after.sell_requested || '', /sold/, 'the sale is requested once the buy is recorded');
  assert.equal(after.next_attempt_at, null, 'to be tried now');
  // (The position as it was, for what follows.)
  await db.query(`UPDATE dex_budget_positions SET sell_requested = NULL, cost = $2, amount = $3, opened_at = $4 WHERE id = $1`, [pos.id, held.cost, held.amount, held.opened_at]);
  // The wallet sells after the signal's first check and before a budget's buy (while the sender's lock was awaited,
  // or an earlier budget's buy was sent): checked again before each budget's buy, so nothing is bought.
  const waited = await signal('0x' + 'cc'.repeat(32));
  await tradeRow('0x' + 'cc'.repeat(32), 'buy', 940);
  const qBefore = db.query, sentBeforeWait = chain.sent.length;
  let checks = 0;
  db.query = async (sql, params) => {
    const r = await qBefore.call(db, sql, params);
    if (/ AS sold$/.test(typeof sql === 'string' ? sql : '') && ++checks === 1) await qBefore.call(db, `INSERT INTO wallet_trades (chain, wallet, tx_hash, block, side, token) VALUES ($1, $2, $3, 941, 'sell', $4)`, ['base', FOLLOWED, '0x' + 'cd'.repeat(32), COIN]);
    return r;
  };
  let waitedR;
  try { waitedR = await budgets.fireCopy(waited); } finally { db.query = qBefore; }
  assert.ok(checks >= 2, `checked again: ${JSON.stringify(waitedR)}`);
  assert.match(waitedR.results?.[0]?.skipped || '', /has sold the coin since/, JSON.stringify(waitedR));
  assert.equal(waitedR.sent, 0);
  assert.equal(chain.sent.length, sentBeforeWait, 'nothing sent');
  // (The buy sent above, never landed here, out of the way of what follows; the budget as it was.)
  await db.query(`DELETE FROM dex_budget_trades WHERE state = 'sent' AND side = 'buy'`);
  chain.setBudget(7n, { owner, validUntil: BigInt(p.validUntil), maxLossBps: 5000, maxImpactBps: 500, maxBuys: 5, executor, periodSecs: 86400, checker: '0x' + 'd0'.repeat(20), quote: WETH, perTradeMax: p.perTradeMax, periodMax: p.periodMax, totalMax: p.totalMax, minLiquidity: p.minLiquidity, maxMcap: p.maxMcap });

  // ── 4. The wallet sells: the copy sells in the same pool, with the checks service's signature of that sale ──
  chain.setPosition(owner, COIN, { budgetId: 7n, executor, checker: checker.address, maxLossBps: 5000, quote: WETH, cost: amountIn, amount: delivered });
  await budgets.syncPosition(pos.id);
  assert.equal((await db.query('SELECT amount FROM dex_budget_positions WHERE id = $1', [pos.id])).rows[0].amount, delivered.toString());
  chain.sellRate.set(COIN, 900n); // 0.0055 WETH back before the fee: above the floor
  await db.query('UPDATE dex_budget_trades SET state = \'landed\'');
  assert.equal(await budgets.copySellSignal('base', FOLLOWED, COIN), 1);
  // A full batch of older positions, due, on a contract that's no longer configured (an earlier deployment): they
  // can't keep this one's sale waiting.
  const bcols = 'account_id, chain, owner, executor, checker, quote, quote_symbol, quote_decimals, per_trade, period_max, period_secs, max_buys, total_max, max_mcap, min_liquidity, max_impact_bps, max_loss_bps, valid_until';
  const { rows: [gone] } = await db.query(`INSERT INTO dex_budgets (contract, ${bcols}) SELECT $2, ${bcols} FROM dex_budgets WHERE id = $1 RETURNING id`, [pos.budget_id, '0x' + 'e7'.repeat(20)]);
  await db.query(`INSERT INTO dex_budget_positions (budget_id, account_id, chain, owner, token, route, quote, cost, amount, opened_at)
    SELECT $2, account_id, chain, owner, '0x' || lpad(to_hex(n), 40, '0'), route, quote, cost, amount, opened_at - n * interval '1 minute'
      FROM dex_budget_positions, generate_series(1, 20) n WHERE id = $1`, [pos.id, gone.id]);
  assert.equal(await budgets.exits(budgets.config()), 1);
  await db.query('DELETE FROM dex_budgets WHERE id = $1', [gone.id]);
  const sale =tx.BUDGETS.parseTransaction({ data: chain.sent.at(-1).tx.data });
  assert.equal(sale.name, 'sell');
  const [sOwner, sToken, sRoute, sAmount, sMin, sDeadline, sSig] = sale.args;
  assert.deepEqual([sOwner.toLowerCase(), sToken.toLowerCase(), Number(sRoute.venue), sAmount], [owner, COIN, AERO.venue, delivered]);
  const gross = delivered / 900n;
  assert.equal(sMin, (gross - gross / 100n) * 9850n / 10000n);
  assert.equal(ethers.recoverAddress(service.evmCheckDigest({ chainId: 84532, contract: CONTRACT, budgetId: 7n, token: COIN, route: AERO, sell: true, amount: delivered, minOut: sMin, seq: (1n << 128n) | delivered, deadline: sDeadline }), sSig).toLowerCase(), checker.address.toLowerCase());
  assert.equal((await db.query('SELECT exit_reason FROM dex_budget_positions WHERE id = $1', [pos.id])).rows[0].exit_reason, 'copy_sell');

  // ── 4b. A coin no venue the contract has holds a pool of: through 0x once a 0x API key is set (above, with none, no
  // pool to buy in). The checks service asks 0x itself for exactly what the contract trades, signs that calldata's hash
  // and returns it; the coins to the user's hold, a sale's proceeds to the contract, and only a position it bought
  // through 0x sells through 0x ──
  {
    const zeroex = require('../src/trade/zeroex');
    const zxm = require('../src/trade/dexBudgetZeroEx');
    const hold = chain.holdOf(owner);
    const asked = [];
    let payTo = null; // a quote paying someone else
    let quotedSettler = null; // a quote for another Settler than the registry's now
    const realTransport = zeroex.setTransport(async (_path, q) => {
      asked.push(q);
      const settler = quotedSettler || chain.settler;
      // What the stand-in chain delivers for it: a buy at the coin's rate; a sale's proceeds before the contract's fee.
      const out = q.buyToken === LONELY ? BigInt(q.sellAmount) * (chain.buyRate.get(LONELY) ?? 0n) : BigInt(q.sellAmount) / (chain.sellRate.get(LONELY) ?? 1n);
      // The Settler pays at least the quote's minimum, as 0x's does (the trade service reads that back: zeroex.js, TD-1).
      const data = zxm.SETTLER.encodeFunctionData('execute', [[payTo || q.recipient || q.taker, q.buyToken, out * 985n / 1000n], ['0x'], ethers.ZeroHash]);
      return { liquidityAvailable: true, buyAmount: String(out), minBuyAmount: String(out * 985n / 1000n), transaction: { to: params.ZEROEX.allowanceHolder, data: zxm.AH.encodeFunctionData('exec', [settler, q.sellToken, q.sellAmount, settler, data]), value: '0' } };
    });
    const realPairs = dexs.pairs;
    dexs.pairs = async (_c, tokens) => Object.fromEntries(tokens.map(x => [x, { price_usd: coinUsd, liquidity_usd: 1_000_000 }]));
    try {
      chain.setBudget(7n, { owner, validUntil: BigInt(p.validUntil), maxLossBps: 5000, maxImpactBps: 500, maxBuys: 5, executor, periodSecs: 86400, checker: checker.address, quote: WETH, perTradeMax: p.perTradeMax, periodMax: p.periodMax, totalMax: p.totalMax, minLiquidity: p.minLiquidity, maxMcap: p.maxMcap });
      chain.buyRate.set(LONELY, 1000n);
      Object.assign(env, { zeroExApiKey: 'stand-in' });
      // 0x quoting another Settler than its registry names now (it's moving to a new one), or paying someone else: not bought.
      const sentBefore0x = chain.sent.length;
      quotedSettler = '0x' + '5f'.repeat(20);
      const zs0 = await budgets.onFollowedBuy('base', { wallet: FOLLOWED, token: LONELY, tx: '0x' + 'd1'.repeat(32), usd: 300, amount_whole: 100 });
      assert.match((await budgets.fireCopy(zs0)).results[0].skipped, /the checks service refused it: 0x couldn't quote it: 0x's quote goes through 0x5f5f\w+, which 0x's registry doesn't name as its Settler/);
      quotedSettler = null;
      payTo = FOLLOWED;
      const zs1 = await budgets.onFollowedBuy('base', { wallet: FOLLOWED, token: LONELY, tx: '0x' + 'd2'.repeat(32), usd: 300, amount_whole: 100 });
      assert.match((await budgets.fireCopy(zs1)).results[0].skipped, /the checks service refused it: 0x couldn't quote it: 0x's quote pays 0x\w+, not the wallet it's for/);
      // The venues' pools unreadable (an RPC error): not taken for no pool, so not through 0x; skipped.
      const UNREAD = '0x' + 'c2'.repeat(20);
      chain.hold(UNREAD, ethers.ZeroAddress, 0n);
      chain.poolOfFails = true;
      const zsU = await budgets.onFollowedBuy('base', { wallet: FOLLOWED, token: UNREAD, tx: '0x' + 'd4'.repeat(32), usd: 300, amount_whole: 100 });
      assert.match((await budgets.fireCopy(zsU)).results[0].skipped, /No pool to buy in: its pools couldn't be read/);
      chain.poolOfFails = false;
      assert.equal(chain.sent.length, sentBefore0x, 'nothing sent');
      payTo = null;
      // The user holds the coin, bought in a listed pool that has since thinned: not added to through 0x (its sales would
      // go through 0x, which sells only what was bought there).
      const { rows: [poolHeld] } = await db.query(
        `INSERT INTO dex_budget_positions (budget_id, account_id, chain, owner, token, route, pool, quote)
         SELECT id, account_id, chain, owner, $1, $2, $3, quote FROM dex_budgets WHERE budget_id = 7 RETURNING id`,
        [LONELY, JSON.stringify({ venue: 1, fee: 0, tickSpacing: 0, native: false }), V2_POOL]);
      const zsP = await budgets.onFollowedBuy('base', { wallet: FOLLOWED, token: LONELY, tx: '0x' + 'd5'.repeat(32), usd: 300, amount_whole: 100 });
      assert.match((await budgets.fireCopy(zsP)).results[0].skipped, /holds this coin bought in a listed pool.*couldn't be sold through 0x/);
      await db.query('DELETE FROM dex_budget_positions WHERE id = $1', [poolHeld.id]);
      // And the reverse: the user holds a coin bought through 0x, and a pool of it deep enough has opened since: not added
      // to in that pool (its depth was checked for this buy, not for selling the whole holding, which stays on 0x).
      const OPENED = '0x' + 'c3'.repeat(20);
      const OPENED_POOL = '0x' + 'a7'.repeat(20);
      chain.hold(OPENED, ethers.ZeroAddress, 0n);
      chain.pool(OPENED, WETH, UNIV2, OPENED_POOL);
      chain.hold(WETH, OPENED_POOL, 50n * E18);
      chain.buyRate.set(OPENED, 1000n);
      const { rows: [zxHeld] } = await db.query(
        `INSERT INTO dex_budget_positions (budget_id, account_id, chain, owner, token, route, pool, quote)
         SELECT id, account_id, chain, owner, $1, $2, NULL, quote FROM dex_budgets WHERE budget_id = 7 RETURNING id`,
        [OPENED, JSON.stringify(zxm.ROUTE)]);
      const zsO = await budgets.onFollowedBuy('base', { wallet: FOLLOWED, token: OPENED, tx: '0x' + 'd6'.repeat(32), usd: 300, amount_whole: 100 });
      assert.match((await budgets.fireCopy(zsO)).results[0].skipped, /holds this coin bought through 0x: it's added to only through 0x/);
      const { rows: [kept] } = await db.query('SELECT route, pool FROM dex_budget_positions WHERE id = $1', [zxHeld.id]);
      assert.deepEqual([kept.route.venue, kept.pool], [255, null], 'its route still 0x');
      await db.query('DELETE FROM dex_budget_positions WHERE id = $1', [zxHeld.id]);
      assert.equal(chain.sent.length, sentBefore0x, 'nothing sent');
      // Bought through 0x.
      const zs = await budgets.onFollowedBuy('base', { wallet: FOLLOWED, token: LONELY, tx: '0x' + 'd3'.repeat(32), usd: 300, amount_whole: 100 });
      const zr = await budgets.fireCopy(zs);
      assert.equal(zr.sent, 1, JSON.stringify(zr));
      const zb = tx.BUDGETS.parseTransaction({ data: chain.sent.at(-1).tx.data });
      const [, zToken, zRoute, zAmount, zMin, zDeadline, zSig, zData] = zb.args;
      assert.deepEqual([zb.name, zToken.toLowerCase(), Number(zRoute.venue)], ['buy', LONELY, 255]);
      const zCall = zxm.readSettlerCall(zData);
      assert.deepEqual({ ...zCall, minAmountOut: undefined }, { recipient: hold, buyToken: LONELY, minAmountOut: undefined, actions: 1 }, 'the coins to the owner\'s hold');
      assert.ok(zCall.minAmountOut > 0n, 'at least 0x\'s own minimum (read back: zeroex.js, TD-1)');
      assert.deepEqual([asked.at(-1).taker, asked.at(-1).recipient, asked.at(-1).sellAmount, asked.at(-1).slippageBps], [CONTRACT, hold, String(zAmount - zAmount / 100n), 150], 'the checks service\'s quote for what the contract trades, less the fee');
      assert.equal(ethers.recoverAddress(service.evmCheckDigest({ chainId: 84532, contract: CONTRACT, budgetId: 7n, token: LONELY, route: zxm.ROUTE, sell: false, amount: zAmount, minOut: zMin, seq: 0n, deadline: zDeadline, swapData: zData }), zSig).toLowerCase(), checker.address.toLowerCase(), 'the checks service signed this calldata');
      const zDelivered = (zAmount - zAmount / 100n) * 1000n;
      assert.equal(zMin, zDelivered * 9925n / 10000n, 'its slippage half the checks service\'s 1.5% gap from its own quote');
      const { rows: [zSig2] } = await db.query(`SELECT checks, pool FROM check_decisions WHERE coin = $1 AND min_out IS NOT NULL ORDER BY id DESC LIMIT 1`, [LONELY]);
      assert.deepEqual(zSig2.checks.filter(x => ['route', 'depth', 'price'].includes(x.check)).map(x => x.check), ['route', 'depth', 'price']);
      const { rows: [zsg] } = await db.query('SELECT checks FROM dex_copy_signals WHERE id = $1', [zs]);
      assert.match(zsg.checks.find(x => x.check === 'pool').detail, /^0x: no pool of it with WETH on the venues the contract has, so through 0x .*by the checks service's own quote/);
      const { rows: [zpos] } = await db.query('SELECT id, route, pool FROM dex_budget_positions WHERE token = $1', [LONELY]);
      assert.deepEqual([zpos.route.venue, zpos.pool], [255, null]);
      // Sold through 0x: the proceeds to the contract, which pays the owner after the fee.
      chain.setPosition(owner, LONELY, { budgetId: 7n, executor, checker: checker.address, maxLossBps: 5000, quote: WETH, cost: zAmount, amount: zDelivered });
      await budgets.syncPosition(zpos.id);
      chain.sellRate.set(LONELY, 900n);
      await db.query('UPDATE dex_budget_trades SET state = \'landed\' WHERE token = $1', [LONELY]);
      // Its buy signed 30 minutes before it landed, under a longer signature lifetime than the one set now: the sale
      // still finds it, by the deadline it was signed with.
      await db.query(`UPDATE check_decisions SET created_at = now() - interval '30 minutes', deadline = extract(epoch FROM now())::bigint + 60
        WHERE coin = $1 AND side = 'buy' AND venue = '0x' AND verdict = 'signed' AND min_out IS NOT NULL`, [LONELY]);
      assert.equal(await budgets.copySellSignal('base', FOLLOWED, LONELY), 1);
      assert.equal(await budgets.exits(budgets.config()), 1);
      const zsale = tx.BUDGETS.parseTransaction({ data: chain.sent.at(-1).tx.data });
      const [zo, zt, zsr, zsa, zsm, zsd, zss, zsData] = zsale.args;
      assert.deepEqual([zsale.name, zo.toLowerCase(), zt.toLowerCase(), Number(zsr.venue), zsa], ['sell', owner, LONELY, 255, zDelivered]);
      assert.deepEqual([zxm.readSettlerCall(zsData).recipient, zxm.readSettlerCall(zsData).buyToken], [CONTRACT, WETH], 'the proceeds to the contract');
      assert.deepEqual([asked.at(-1).sellToken, asked.at(-1).buyToken, asked.at(-1).sellAmount, asked.at(-1).recipient], [LONELY, WETH, String(zDelivered), undefined]);
      assert.equal(ethers.recoverAddress(service.evmCheckDigest({ chainId: 84532, contract: CONTRACT, budgetId: 7n, token: LONELY, route: zxm.ROUTE, sell: true, amount: zDelivered, minOut: zsm, seq: (1n << 128n) | zDelivered, deadline: zsd, swapData: zsData }), zss).toLowerCase(), checker.address.toLowerCase());
      const listed0x = await budgets.list(account);
      assert.equal(listed0x.positions.find(x => x.token === LONELY).venue, '0x');
      await db.query('DELETE FROM dex_budget_trades WHERE token = $1', [LONELY]);
      await db.query('DELETE FROM dex_budget_positions WHERE token = $1', [LONELY]);
      chain.setPosition(owner, LONELY, null);
    } finally {
      zeroex.setTransport(realTransport);
      dexs.pairs = realPairs;
      Object.assign(env, { zeroExApiKey: '' });
    }
  }

  // ── 5. The settings, without a signature; cancelling and withdrawing are the user's calls ──
  const set = await budgets.setSettings(account, prep.budget.id, { max_slip_pct: 25, take_profit_x: 3 });
  assert.deepEqual([set.budget.max_slip_pct, set.budget.take_profit_x], [25, 3]);
  const c = await budgets.cancel(account, prep.budget.id);
  assert.equal(tx.BUDGETS.parseTransaction({ data: c.calls.calls[0].data }).name, 'cancelBudget');
  assert.equal(tx.ERC20.decodeFunctionData('approve', c.calls.calls[1].data)[1], 0n, 'the approval revoked');
  const w = await budgets.withdraw(account, pos.id);
  assert.deepEqual(tx.BUDGETS.decodeFunctionData('withdraw', w.calls.calls[0].data).map(String).map(x => x.toLowerCase()), [COIN]);
  const listed = await budgets.list(account);
  assert.equal(listed.positions[0].venue, 'Aerodrome');

  // ── 6. A copy budget on Robinhood Chain is kept too (migration 075 widens 068's chain list); not another chain ──
  const cols = 'account_id, contract, owner, executor, checker, quote, quote_symbol, quote_decimals, per_trade, period_max, period_secs, max_buys, total_max, max_mcap, min_liquidity, max_impact_bps, max_loss_bps, valid_until';
  const { rows: [robin] } = await db.query(`INSERT INTO dex_budgets (chain, ${cols}) SELECT 'robinhood', ${cols} FROM dex_budgets LIMIT 1 RETURNING id`);
  assert.ok(robin, 'a Robinhood Chain budget saved');
  await db.query('DELETE FROM dex_budgets WHERE id = $1', [robin.id]);
  await assert.rejects(db.query(`INSERT INTO dex_budgets (chain, ${cols}) SELECT 'solana', ${cols} FROM dex_budgets LIMIT 1`), /dex_budgets_chain_check/);
});
