/**
 * Trade service second audit, TS-5: the executor signs its EVM budget trades at whatever fee the RPC suggests.
 *
 * memeBudgets.send and dexBudgets.send (memeBudgets.js:315-327, dexBudgets.js:359-371), and memeOrders' fills
 * (memeOrders.js:1241-1247), take the fee from the executor's populateTransaction, which fills it from the RPC's own
 * latest block and eth_maxPriorityFeePerGas (ethers' getFeeData), and check only that the executor can pay it. Nothing
 * caps it: the no-ops have a ceiling (privateSend.noOpCeiling, NOOP_MAX_FEE_GWEI), the Solana executor a priority cap
 * (solanaOrders.js:62, 862-868: 0.001 SOL), the fee suggestions the Trade desk offers a ceiling against a lying RPC
 * (fees.js, audit TD-6), payouts a ceiling (CLAUDE.md), but the executor's own trades none. An RPC that answers a
 * 5,000 gwei priority fee (a bad or compromised endpoint, or the public fallback, rpcUrls()[0] when none is set)
 * makes every buy and sale pay it, from RektBull's executor balance, until it runs dry; the users' budgets aren't
 * touched (the contract's limits), but their exits then stop for want of gas.
 *
 * SAFE expectation: no executor trade is signed with a fee per gas above the chain's ceiling.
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
require('../src/providers/dexscreener').tokenPairs = async () => [];

const WETH = params.PARAMS.base.wrapped.toLowerCase();
const COIN = '0x' + 'c0'.repeat(20);
const FOLLOWED = '0x' + 'cc'.repeat(20);
const AERO_POOL = '0x' + 'ae'.repeat(20);
const GWEI = 10n ** 9n;
const AERO = { venue: params.venueId('base', 'Aerodrome'), fee: 0, tickSpacing: 0, native: false };

test('TS-5: an exit is never signed at a fee per gas above the chain\'s ceiling', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const user = ethers.Wallet.createRandom();
  const exec = ethers.Wallet.createRandom();
  const checker = ethers.Wallet.createRandom();
  const owner = user.address.toLowerCase();
  const executor = exec.address.toLowerCase();
  const saved = { ...env };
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
  const zeroex = require('../src/trade/zeroex');
  const was0x = zeroex.setTransport(async (path, q) => chain.zeroExPrice(path, q));
  budgets._setExecutor(async () => ({
    address: executor,
    signer: {
      // What ethers' populateTransaction fills in from an RPC that answers eth_maxPriorityFeePerGas with 5,000 gwei.
      populateTransaction: async c => ({ to: c.to, data: c.data, value: 0n, chainId: 8453, nonce: c.nonce ?? chain.sent.length, gasLimit: 400_000n, maxFeePerGas: 5_000n * GWEI + 2_000_000_000n, maxPriorityFeePerGas: 5_000n * GWEI, type: 2 }),
      signTransaction: t2 => exec.signTransaction(t2),
    },
  }));
  const prices = require('../src/providers/prices');
  const dexs = require('../src/providers/dexscreener');
  const orig = { usd: prices.usdPrice, pairs: dexs.pairs };
  t.after(async () => {
    prices.usdPrice = orig.usd; dexs.pairs = orig.pairs; zeroex.setTransport(was0x);
    budgets._setProvider(null); budgets._setExecutor(null); service._setEvmProvider(null); keys._reset();
    params.PARAMS.base.chainId = chainId;
    Object.assign(env, saved);
    await db.getPool().end();
  });
  prices.usdPrice = async id => ({ 'coingecko:ethereum': 3000 })[id] ?? null;
  dexs.pairs = async (_c, tokens) => Object.fromEntries(tokens.map(x => [x, { price_usd: 3 }]));

  chain.native.set(executor, 10n * E18); // enough to pay it
  chain.hold(COIN, ethers.ZeroAddress, 0n);
  chain.hold(WETH, owner, E18);
  chain.pool(COIN, WETH, AERO, AERO_POOL);
  chain.hold(WETH, AERO_POOL, 10n * E18);
  chain.buyRate.set(COIN, 1000n);
  chain.sellRate.set(COIN, 900n);

  // An open copy budget and its position, as a landed copy buy leaves them; the followed wallet has just sold.
  const validUntil = Math.floor(Date.now() / 1000) + 7 * 86400;
  const perTrade = 5n * E18 / 1000n;
  chain.setBudget(7n, { owner, validUntil: BigInt(validUntil), maxLossBps: 5000, maxImpactBps: 500, maxBuys: 5, executor, periodSecs: 86400, checker: checker.address, quote: WETH, perTradeMax: perTrade, periodMax: perTrade * 5n, totalMax: perTrade * 10n, minLiquidity: 67n * E18 / 10n, maxMcap: 5000n * E18 });
  const cost = perTrade; const amount = (perTrade - perTrade / 100n) * 1000n;
  chain.setPosition(owner, COIN, { budgetId: 7n, executor, checker: checker.address, maxLossBps: 5000, quote: WETH, cost, amount });
  const { rows: [{ id: acct }] } = await db.query(`INSERT INTO accounts (wallet) VALUES ($1) RETURNING id`, [owner]);
  const { rows: [b] } = await db.query(`INSERT INTO dex_budgets (account_id, chain, contract, budget_id, owner, executor, checker, quote, quote_symbol, quote_decimals, per_trade, period_max, period_secs, max_buys, total_max, max_mcap, min_liquidity, max_impact_bps, max_loss_bps, valid_until, state, confirmed_at)
    VALUES ($1, 'base', $2, 7, $3, $4, $5, $6, 'WETH', 18, $7, $8, 86400, 5, $9, $10, $11, 500, 5000, to_timestamp($12), 'open', now()) RETURNING id`,
  [acct, CONTRACT, owner, executor, checker.address.toLowerCase(), WETH, perTrade.toString(), (perTrade * 5n).toString(), (perTrade * 10n).toString(), (5000n * E18).toString(), (67n * E18 / 10n).toString(), validUntil]);
  await db.query(`INSERT INTO dex_budget_positions (budget_id, account_id, chain, owner, token, route, pool, quote, cost, amount, copy_wallet, sell_requested)
    VALUES ($1, $2, 'base', $3, $4, $5, $6, $7, $8, $9, $10, 'the wallet it copied (0xcccc…cccc) sold')`,
  [b.id, acct, owner, COIN, JSON.stringify(AERO), AERO_POOL, WETH, cost.toString(), amount.toString(), FOLLOWED]);

  const cfg = budgets.config();
  const before = chain.sent.length;
  await budgets.exits(cfg);
  const sales = chain.sent.slice(before).filter(s => tx.BUDGETS.parseTransaction({ data: s.tx.data }).name === 'sell');
  const ceiling = require('../src/trade/privateSend').noOpCeiling('base');
  assert.equal(sales.length <= 1, true);
  const paid = sales.map(s => s.tx.maxFeePerGas);
  assert.deepEqual(paid.filter(f => f > ceiling).map(f => `${f / GWEI} gwei`), [], `an exit signed at a fee per gas over Base's ceiling (${ceiling / GWEI} gwei): up to ${paid.map(f => (f * 400_000n * 13n / 10n) / (E18 / 1000n)).join(', ')} thousandths of an ETH for one sale`);
});

test('TS-5: an executor trade is lowered to the ceiling, and held while the network\'s own fee is over it', async () => {
  require('../src/config/env').databaseUrl = '';
  const ps = require('../src/trade/privateSend');
  const owners = require('../src/alerts/owners');
  const was = owners.alertOwners;
  const told = [];
  owners.alertOwners = async (...a) => { told.push(a); return 1; };
  try {
    const ceiling = ps.tradeFeeCeiling('base');
    assert.equal(ceiling, 2n * GWEI, 'Base: the no-op\'s ceiling by default');
    // A lying priority fee: lowered to the ceiling, the priority never above the most per gas.
    const t = await ps.capTradeFee('base', { maxFeePerGas: 5_002n * GWEI, maxPriorityFeePerGas: 5_000n * GWEI }, { gasPrice: GWEI / 10n }, 'a budget sell');
    assert.deepEqual([t.maxFeePerGas, t.maxPriorityFeePerGas], [ceiling, ceiling]);
    const legacy = await ps.capTradeFee('bsc', { gasPrice: 500n * GWEI }, { gasPrice: GWEI }, 'a budget buy');
    assert.equal(legacy.gasPrice, ps.tradeFeeCeiling('bsc'));
    // The node's own price over the ceiling: nothing signed, and the owners are told.
    await assert.rejects(ps.capTradeFee('base', { maxFeePerGas: 9n * GWEI, maxPriorityFeePerGas: GWEI }, { gasPrice: 3n * GWEI }, 'a budget sell'), e => e.feeCeiling && /over RektBull's ceiling/.test(e.message));
    assert.equal(told.length, 1);
    assert.match(told[0][3], /EXECUTOR_MAX_FEE_GWEI_BASE/);
    // Its own setting, apart from the no-op's.
    process.env.EXECUTOR_MAX_FEE_GWEI_BASE = '5';
    assert.equal(ps.tradeFeeCeiling('base'), 5n * GWEI);
    // A setting that isn't a number of gwei never turns the ceiling off (#272 review): the no-op's is used.
    for (const bad of ['2gwei', '0', '-1', 'Infinity', 'abc']) {
      process.env.EXECUTOR_MAX_FEE_GWEI_BASE = bad;
      assert.equal(ps.tradeFeeCeiling('base'), 2n * GWEI, bad);
    }
  } finally { owners.alertOwners = was; delete process.env.EXECUTOR_MAX_FEE_GWEI_BASE; }
});
