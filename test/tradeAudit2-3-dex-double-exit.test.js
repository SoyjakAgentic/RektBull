/**
 * Trade service second audit, TS-3: two exit passes at once sign and send two sales of one DEX budget position.
 *
 * The trade service runs dexBudgets.exits() on its tick and, from its listener, whenever a followed wallet's sale is
 * NOTIFYed (EXIT_CHANNEL). The listener's `exiting` flag only keeps two listener passes apart: a NOTIFY that arrives
 * while the tick's pass is running starts a second pass. Both read the position before either records a sale (the
 * "no sale in flight" clause of exits()' SELECT is read once, at the start), both get the checks service's signature,
 * and both send a sale under the sender's lock, one after the other (dexBudgets.js:707-765). memeBudgets.exits() has
 * the same gap: its re-read under the lock (memeBudgets.js:817-821) compares the onchain position, which doesn't change
 * until the first sale lands, and the row's state, not a sale in flight; sniper.exits() (sniper.js:384-444) takes no
 * lock at all. The second sale reverts onchain once the first lands (the contract's seq moved), so the user loses
 * nothing; the executor pays gas for it, on every chain the budgets run on, Ethereum included.
 *
 * SAFE expectation: one position, one sale sent, however many exit passes run at once.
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
const AERO = { venue: params.venueId('base', 'Aerodrome'), fee: 0, tickSpacing: 0, native: false };

test('TS-3: two exit passes at once send one sale of a DEX budget position, not two', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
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
      populateTransaction: async c => ({ to: c.to, data: c.data, value: 0n, chainId: 8453, nonce: c.nonce ?? chain.sent.length, gasLimit: 400_000n, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1_000_000n, type: 2 }),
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

  chain.native.set(executor, E18);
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

  // The tick's pass and the listener's pass (a NOTIFY on EXIT_CHANNEL while the tick runs), at once.
  const cfg = budgets.config();
  const before = chain.sent.length;
  const got = await Promise.all([budgets.exits(cfg), budgets.exits(cfg)]);
  const sales = chain.sent.slice(before).filter(s => tx.BUDGETS.parseTransaction({ data: s.tx.data }).name === 'sell');
  const { rows: recorded } = await db.query(`SELECT nonce, state FROM dex_budget_trades WHERE side = 'sell' ORDER BY id`);
  assert.ok(sales.length >= 1, `a sale was sent (exits returned ${JSON.stringify(got)})`);
  assert.equal(sales.length, 1, `one position, one sale; sent ${sales.length}, at nonces ${JSON.stringify(recorded.map(r => r.nonce))}`);
});
