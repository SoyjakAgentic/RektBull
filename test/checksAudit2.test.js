/**
 * Second audit of the checks service (src/checks/) and the DEX-budget trade-service code around it (23 December 2026):
 * the reviewer's proof of each finding, turned into a regression test that asserts the fixed behaviour
 * (docs/AUDIT_BRIEF.md, "Second Opus audit: the checks service").
 *
 *   CK2-1  a pool trade is held to 3% of the checks service's own 0x price for the same trade, whichever pool it names
 *   CK2-2  the coin checks refuse a coin GoPlus, the explorer or the RPC couldn't check, and the checks service takes no
 *          provider switch from the database every service shares
 *   CK2-3  the caller is read from the one token Cloud Run checked; a request with two is refused
 *   CK2-4  a buy is signed only on a scan at most CHECKS_COIN_SCAN_TTL_SECONDS old; signals have an hourly budget
 *   CK2-5  another DEX's dust pairs and an empty v4 pool the PositionManager doesn't know don't keep a coin off 0x
 *   CK2-6  (not fixed until the checks service has its own database role) the 0x-sale rule rests on a shared table
 *   CK2-7  a pool at an unusual fee tier DexScreener doesn't list is found
 *   CK2-8  no RPC URL, and so no key, in what the checks service returns or records, or on the user's budget screen
 *   CK2-9  a sale's reads in the checks service are protective, so the day's ordinary reads don't stop exits
 *
 * No network: every provider is a stand-in. The tests that need Postgres run with TEST_DATABASE_URL (a database of
 * their own: they drop and re-create its public schema).
 */
process.env.DATABASE_URL = '';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const axios = require('axios');
const jwt = require('jsonwebtoken');
const { ethers } = require('ethers');

const env = require('../src/config/env');
const keys = require('../src/checks/keys');
const service = require('../src/checks/service');
const zx = require('../src/trade/dexBudgetZeroEx');
const params = require('../src/trade/dexBudgetParams');
const dexTx = require('../src/trade/dexBudgetTx');
const pools = require('../src/trade/dexBudgetPools');
const dexs = require('../src/providers/dexscreener');
const prices = require('../src/providers/prices');
const usage = require('../src/providers/usage');

const DB = process.env.TEST_DATABASE_URL;
const P = params.PARAMS.base;
const WETH = P.wrapped.toLowerCase();
const E18 = 10n ** 18n;
const NOW = 1_800_000_000;
const venue = name => params.venueId('base', name);
const UNI3 = venue('Uniswap v3');
const AERO = venue('Aerodrome');
const V4 = venue('Uniswap v4');
const rkey = r => `${Number(r.venue)}:${Number(r.fee || 0)}:${Number(r.tickSpacing || 0)}:${!!r.native}`;
const addr = () => ethers.Wallet.createRandom().address.toLowerCase();

/**
 * The checks service set up for EVM as in test/checks.test.js (a throwaway checker key on Base's test chain id), with a
 * stand-in chain: the DEX Budgets contract's budget 7 (WETH; maxImpactBps 500, minLiquidity 1 WETH, 1 WETH a buy) and
 * the owner's position (1,000 coins, opened at openedAt), the pools its lookup finds (s.pools, by route), the coin's and
 * WETH's decimals, and `s.extra` for any other contract. Every call's address is kept in s.calls.
 */
function evmWorld(t) {
  const saved = { ...env };
  const chainId = P.chainId;
  t.after(() => { Object.assign(env, saved); keys._reset(); P.chainId = chainId; });
  P.chainId = 84532;
  const contract = addr();
  const checker = new ethers.Wallet('0x' + '11'.repeat(32));
  Object.assign(env, {
    dexBudgets: { base: contract }, devCheckerKey: checker.privateKey, kmsCheckerKeyVersion: '', dexBudgetsChecker: checker.address.toLowerCase(),
    nodeEnv: 'test', databaseUrl: '', memeBudgetsExecutor: '', memeOrdersExecutor: '', sessionKeyAddress: '', checksTtlSeconds: 120,
    checksMaxPriceGapBps: 2000, checksZeroExGapBps: 150, checksPoolGapBps: 300, checksCoinScanTtlSeconds: 300, providerDailyLimits: {},
  });
  keys._reset();
  const iface = new ethers.Interface(service.DEX_BUDGETS_ABI);
  const DEC = new ethers.Interface(['function decimals() view returns (uint8)']);
  const owner = ethers.Wallet.createRandom().address;
  const hold = addr();
  const coin = addr();
  const s = {
    budget: { maxImpactBps: 500, minLiquidity: E18, perTradeMax: E18, totalUsed: 0n },
    position: { budgetId: 7n, openedAt: NOW - 1000, amount: 1000n * E18 },
    pools: {}, calls: [], extra: null,
  };
  const provider = {
    call: async c => {
      const to = String(c.to).toLowerCase();
      s.calls.push(to);
      if (to === contract) {
        // Only the reads the ABI names; anything else (a sale simulated, #238) goes to s.extra.
        const p = iface.parseTransaction({ data: c.data }) || { name: null };
        if (p.name === 'budgets') {
          return iface.encodeFunctionResult('budgets', [owner, 2_000_000_000, 5000, s.budget.maxImpactBps, 5, ethers.ZeroAddress, 86400, checker.address, WETH,
            s.budget.perTradeMax, s.budget.perTradeMax, s.budget.perTradeMax * 10n, s.budget.totalUsed, s.budget.minLiquidity, 10n ** 40n]);
        }
        if (p.name === 'positions') return iface.encodeFunctionResult('positions', [s.position.budgetId, s.position.executor || ethers.ZeroAddress, checker.address, s.position.openedAt, 5000, WETH, 2_000_000_000, s.position.trades ?? 0, E18 / 10n, s.position.amount]);
        if (p.name === 'holdOf') return iface.encodeFunctionResult('holdOf', [hold]);
        if (p.name === 'poolOf') return iface.encodeFunctionResult('poolOf', [s.pools[rkey(p.args[2])] || ethers.ZeroAddress]);
      }
      if (s.extra) { const out = await s.extra(c, to); if (out !== undefined) return out; }
      if (to === coin || to === WETH) return DEC.encodeFunctionResult('decimals', [18]);
      throw new Error(`unexpected call to ${to}`);
    },
  };
  // The checker's signature of exactly this trade, as the contract's checkDigest computes it.
  const signer = (r, { sell, route, amount, minOut, seq, swapData = '0x' }) => ethers.recoverAddress(service.evmCheckDigest({
    chainId: 84532, contract, budgetId: 7n, token: coin, route, sell, amount, minOut, seq, deadline: NOW + 120, swapData,
  }), r.signature).toLowerCase();
  return { contract, checker, owner, hold, coin, s, provider, signer };
}

/** Base's Slipstream factories' tick spacings (the pools finder asks, CK2-7) and its v4 PoolManager's empty state. */
const TICKS = new ethers.Interface(['function tickSpacings() view returns (int24[])']);
const MANAGER = new ethers.Interface(['function extsload(bytes32) view returns (bytes32)']);
const SLIPSTREAMS = P.venues.filter(v => v.lookup === params.LOOKUP.getPoolTick).map(v => v.factory.toLowerCase());
const POOL_MANAGER = P.venues.find(v => v.lookup === params.LOOKUP.v4).factory.toLowerCase();
function baseFactories(c, to, v4 = {}) {
  if (SLIPSTREAMS.includes(to)) return TICKS.encodeFunctionResult('tickSpacings', [dexTx.SLIPSTREAM_TICKS]);
  if (to === POOL_MANAGER) return MANAGER.encodeFunctionResult('extsload', [ethers.toBeHex(v4[MANAGER.decodeFunctionData('extsload', c.data)[0].toLowerCase()] ?? 0n, 32)]);
  return undefined;
}

/** 0x's price endpoint, stood in: `out(q)` gives its buyAmount for a request (the checks service's reference, CK2-1). */
function zeroExPrices(t, out) {
  const zeroex = require('../src/trade/zeroex');
  const was = zeroex.setTransport(async (path, q) => {
    assert.match(path, /\/swap\/allowance-holder\/price$/, 'a price only: no transaction');
    const got = out(q);
    return got === null ? { liquidityAvailable: false } : { liquidityAvailable: true, buyAmount: String(got), sellAmount: String(q.sellAmount) };
  });
  t.after(() => zeroex.setTransport(was));
}

/** DexScreener's price for every coin ($1 a coin) and WETH's from RektBull's prices ($2,500), restored afterwards. */
function marketPrices(t, { coinUsd = 1, liquidityUsd = 400_000 } = {}) {
  const orig = { pairs: dexs.pairs, usd: prices.usdPrice };
  t.after(() => { dexs.pairs = orig.pairs; prices.usdPrice = orig.usd; });
  dexs.pairs = async (_c, tokens) => Object.fromEntries(tokens.map(x => [x, { price_usd: coinUsd, liquidity_usd: liquidityUsd }]));
  prices.usdPrice = async id => { assert.equal(id, 'coingecko:ethereum'); return 2500; };
}

/** The checks service's own 0x quote, stood in: 0x's calldata paying the hold (a buy) or the contract (a sale). */
const zeroExQuote = out => async q => ({
  swapData: zx.SETTLER.encodeFunctionData('execute', [[q.side === 'buy' ? q.hold : q.contract, q.side === 'buy' ? q.coin : q.quote, 1n], ['0x'], ethers.ZeroHash]),
  buyAmount: out, minBuyAmount: out,
});

test('CK2-1: a pool trade\'s least out must be within 3% of the checks service\'s own 0x price for the same trade: a sale or a buy at 80% of the market, in a pool someone opened at an unused fee tier, is refused; at 1.5% under, the trade service\'s own ask, it is signed', async t => {
  const w = evmWorld(t);
  marketPrices(t); // the coin at $1, WETH at $2,500
  const deepPool = '0x' + 'de'.repeat(20); // the coin's real market: Aerodrome's classic pool
  const attackerPool = '0x' + 'ad'.repeat(20); // a Uniswap v3 pool the attacker opened at the 0.03% tier (enabled on Base, unused)
  w.s.pools[rkey({ venue: AERO })] = deepPool;
  const route300 = { venue: UNI3, fee: 300, tickSpacing: 0, native: false };
  w.s.pools[rkey(route300)] = attackerPool;
  assert.equal(dexTx.candidates('base', WETH).some(r => r.venue === UNI3 && r.fee === 300), false, 'not a route the trade service itself tries');
  // 0x's price across the chain's pools: the market's (it routes in the deep pool, not the attacker's).
  const asked = [];
  zeroExPrices(t, q => {
    asked.push(q);
    return String(q.sellToken).toLowerCase() === WETH ? BigInt(q.sellAmount) * 2500n : BigInt(q.sellAmount) / 2500n;
  });
  const deps = {
    provider: w.provider, now: () => NOW, coinCheck: async () => ({ passed: true, checks: [] }),
    boughtViaZeroEx: async () => { throw new Error('a pool sale asked the record'); },
  };

  // The sale: the position's 1,000 coins are worth 0.4 WETH (0x's price), 0.396 after RektBull's 1%.
  const fairSale = 396n * 10n ** 15n;
  const SELL = { chain: 'base', budgetId: '7', token: w.coin, route: route300, side: 'sell', owner: w.owner, amount: String(1000n * E18) };
  await assert.rejects(service.checkEvm({ ...SELL, minOut: String(fairSale * 8005n / 10_000n) }, deps),
    /more than 3% under 0x's price for the same trade, across the chain's pools/, 'a fifth of the sale\'s worth to whoever set up the pool: refused');
  assert.deepEqual([asked[0].sellToken, asked[0].buyToken, BigInt(asked[0].sellAmount)], [w.coin, WETH, 1000n * E18], 'priced for exactly this sale');
  await assert.rejects(service.checkEvm({ ...SELL, minOut: String(fairSale * 9699n / 10_000n) }, deps), /more than 3% under 0x's price/);
  const saleOut = fairSale * 9850n / 10_000n; // what the trade service asks: half the gap under its simulation
  const sale = await service.checkEvm({ ...SELL, minOut: String(saleOut) }, deps);
  assert.equal(w.signer(sale, { sell: true, route: route300, amount: 1000n * E18, minOut: saleOut, seq: 1000n * E18 }), w.checker.address.toLowerCase(),
    'signed: in any pool, at the market\'s price; the contract then fills it only if the pool gives that much');
  assert.equal(w.s.calls.includes(attackerPool), false, 'the pool itself needn\'t be read: the least out holds it to the market');
  assert.deepEqual(sale.checks.map(c => c.check), ['position', 'pool', 'price']);
  assert.match(sale.checks.at(-1).source, /0x \(price\)/);

  // The buy: 1 WETH buys 2,475 coins at the market after the fee. 80.05% of that (paying 25% over the market) is refused.
  const fairBuy = 2475n * E18;
  const BUY = { chain: 'base', budgetId: '7', token: w.coin, route: route300, side: 'buy', amount: String(E18) };
  await assert.rejects(service.checkEvm({ ...BUY, minOut: String(fairBuy * 8005n / 10_000n) }, deps), /more than 3% under 0x's price/);
  const buyOut = fairBuy * 9850n / 10_000n;
  const buy = await service.checkEvm({ ...BUY, minOut: String(buyOut) }, deps);
  assert.equal(w.signer(buy, { sell: false, route: route300, amount: E18, minOut: buyOut, seq: 0n }), w.checker.address.toLowerCase(), 'signed at the market\'s price');

  // 0x can't price it: refused, never signed on DexScreener's 20% alone. A sale then looks at the coin's pools on the
  // contract's venues (#238; the next test), and with none to simulate it is refused too.
  zeroExPrices(t, () => null);
  await assert.rejects(service.checkEvm({ ...BUY, minOut: String(buyOut) }, deps), /The price couldn't be checked against 0x: 0x found no liquidity for this trade\./);
  await assert.rejects(service.checkEvm({ ...SELL, minOut: String(saleOut) }, { ...deps, poolsOf: async () => ({ pools: [], unread: [] }) }),
    /The price couldn't be checked against 0x \(0x found no liquidity for this trade\) or in the coin's pools on the contract's venues \(it has no pool on the contract's venues\)\./);

  // Through 0x, as before: the gap there is the budget's impact (5%) against DexScreener and 1.5% against its own quote.
  const zxDeps = {
    ...deps, boughtViaZeroEx: async () => true, keep: async () => {}, poolsOf: async () => ({ pools: [], unread: [] }),
    depthOf: async () => ({ ok: true, haveUsd: 1e6, wantUsd: 2500 }),
  };
  await assert.rejects(service.checkEvm({ ...BUY, minOut: String(fairBuy * 8005n / 10_000n), route: zx.ROUTE }, { ...zxDeps, quoteZeroEx: zeroExQuote(fairBuy) }),
    /more than 5% under DexScreener's price for the same trade .*over the budget's price impact through 0x/);
  await assert.rejects(service.checkEvm({ ...SELL, minOut: String(fairSale * 8005n / 10_000n), route: zx.ROUTE }, { ...zxDeps, quoteZeroEx: zeroExQuote(4n * 10n ** 17n) }),
    /more than 1.5% under 0x's quote for the same trade/);
});

test('#238: when 0x can\'t price a pool sale (rate-limited past its retries, down, or no route), the sale is held to 3% of the best the same sale brings in the coin\'s own pools on the contract\'s venues, each simulated by the contract with a signature that can never fill; a buy still waits for 0x', async t => {
  const w = evmWorld(t);
  marketPrices(t); // the coin at $1, WETH at $2,500
  const zeroex = require('../src/trade/zeroex');
  const slept = [];
  const wasSleep = zeroex.setSleep(async ms => { slept.push(ms); });
  t.after(() => zeroex.setSleep(wasSleep));
  // 0x rate-limits every request: asked again twice (its plan counts in one-second windows), then given up.
  let asked0x = 0; const waits = [];
  const wasTransport = zeroex.setTransport(async (_path, _q, timeout) => { asked0x++; waits.push(timeout); throw Object.assign(new Error('Request failed with status code 429'), { response: { status: 429, headers: {} } }); });
  t.after(() => zeroex.setTransport(wasTransport));

  const deepPool = '0x' + 'de'.repeat(20); // the coin's real market: Aerodrome's classic pool
  const attackerPool = '0x' + 'ad'.repeat(20); // a Uniswap v3 pool the attacker opened at an unused fee tier
  const routeAero = { venue: AERO, fee: 0, tickSpacing: 0, native: false };
  const route300 = { venue: UNI3, fee: 300, tickSpacing: 0, native: false };
  w.s.pools[rkey(routeAero)] = deepPool;
  w.s.pools[rkey(route300)] = attackerPool;
  const executor = addr();
  w.s.position.executor = executor;
  w.s.position.trades = 3; // three trades before: each signature's sequence is (trades << 128) | amount (DB2-1)
  const SEQ = (3n << 128n) | (1000n * E18);
  // The pools the finder reports (the checks service's own reads), deepest first: the real market and the attacker's.
  const listed = { pools: [{ ...routeAero, name: 'Aerodrome', pool: deepPool, depth: String(200n * E18) }, { ...route300, name: 'Uniswap v3', pool: attackerPool, depth: String(E18) }], unread: [] };
  const poolsAsked = [];
  // The contract's sale, simulated: 0.396 WETH to the owner in the deep pool (after RektBull's 1%), 80% of it in the
  // attacker's; an impossible minimum, so BelowMinimum names what it would deliver.
  const BUD = new ethers.Interface(['function sell(address owner, address token, (uint8 venue, uint24 fee, int24 tickSpacing, bool native) r, uint256 amount, uint256 minOut, uint64 deadline, bytes checkerSig, bytes swapData)',
    'error BelowMinimum(uint256 delivered, uint256 minimum)', 'error NotChecked()']);
  const fairSale = 396n * 10n ** 15n;
  const brings = { [rkey(routeAero)]: fairSale, [rkey(route300)]: fairSale * 80n / 100n };
  const sims = [];
  w.s.extra = async (c, to) => {
    if (to !== w.contract) return undefined;
    const call = BUD.parseTransaction({ data: c.data });
    assert.equal(call.name, 'sell');
    sims.push({ from: c.from, call });
    const got = brings[rkey(call.args[2])];
    throw Object.assign(new Error('execution reverted'), { data: got === undefined ? BUD.encodeErrorResult('NotChecked', []) : BUD.encodeErrorResult('BelowMinimum', [got, call.args[4]]) });
  };
  const deps = {
    provider: w.provider, now: () => NOW, coinCheck: async () => ({ passed: true, checks: [] }),
    boughtViaZeroEx: async () => { throw new Error('a pool sale asked the record'); },
    poolsOf: async q => { poolsAsked.push(q); return listed; },
  };
  const SELL = { chain: 'base', budgetId: '7', token: w.coin, route: route300, side: 'sell', owner: w.owner, amount: String(1000n * E18) };

  // The attacker's pool at 80% of the market: refused, against the deep pool's own price for the same sale.
  await assert.rejects(service.checkEvm({ ...SELL, minOut: String(fairSale * 8005n / 10_000n) }, deps),
    /more than 3% under the best the same sale brings in the coin's pools on the contract's venues \(Aerodrome\)/);
  assert.equal(asked0x, 3, '0x asked once and again twice');
  assert.deepEqual(waits, [5000, 5000, 5000], 'each ask waits at most 5 seconds, so the fallback fits in the trade service\'s 30 (#238 review)');
  assert.deepEqual(slept, [1000, 1000], 'a second apart, 0x counting requests in one-second windows');
  assert.equal(poolsAsked[0].provider, w.provider, 'the pools read on the checks service\'s own connection');
  assert.equal(poolsAsked[0].quote, WETH);
  assert.deepEqual(poolsAsked[0].known, [route300], 'the sale\'s own route always among them');
  // Each simulation: from the position's executor, the contract's sale of exactly these coins, with a least out no
  // trade can meet, signed by the checker for that route alone.
  assert.equal(sims.length, 2);
  for (const { from, call } of sims) {
    assert.equal(String(from).toLowerCase(), executor, 'from the position\'s executor');
    assert.deepEqual([call.args[0], call.args[1].toLowerCase(), call.args[3], call.args[4], call.args[7]], [w.owner, w.coin, 1000n * E18, ethers.MaxUint256, '0x']);
    const route = { venue: Number(call.args[2].venue), fee: Number(call.args[2].fee), tickSpacing: Number(call.args[2].tickSpacing), native: call.args[2].native };
    assert.equal(ethers.recoverAddress(service.evmCheckDigest({ chainId: 84532, contract: w.contract, budgetId: 7n, token: w.coin, route, sell: true, amount: 1000n * E18, minOut: ethers.MaxUint256, seq: SEQ, deadline: Number(call.args[5]), swapData: '0x' }), call.args[6]).toLowerCase(),
      w.checker.address.toLowerCase(), 'a simulation\'s signature: a least out no sale meets');
  }
  // In the deep pool, or in any pool at the market's price, at 1.5% under (the trade service's own ask): signed.
  const saleOut = fairSale * 9850n / 10_000n;
  const sale = await service.checkEvm({ ...SELL, route: routeAero, minOut: String(saleOut) }, deps);
  assert.equal(w.signer(sale, { sell: true, route: routeAero, amount: 1000n * E18, minOut: saleOut, seq: SEQ }), w.checker.address.toLowerCase());
  assert.match(sale.checks.at(-1).detail, /the best in its pools 396000000000000000/);
  assert.match(sale.checks.at(-1).source, /base RPC \(the contract's simulation of this sale in each of the coin's 2 pools on its venues; 0x couldn't price it: Request failed with status code 429\)/);
  // A pool priced above the market can only raise the bar: the same ask is then refused against it.
  brings[rkey(route300)] = fairSale * 2n;
  await assert.rejects(service.checkEvm({ ...SELL, route: routeAero, minOut: String(saleOut) }, deps), /more than 3% under the best the same sale brings in the coin's pools on the contract's venues \(Uniswap v3\)/);
  brings[rkey(route300)] = fairSale * 80n / 100n;

  // A buy still waits for 0x: missing a copy costs the user nothing.
  const BUY = { chain: 'base', budgetId: '7', token: w.coin, route: routeAero, side: 'buy', amount: String(E18) };
  const before = sims.length;
  await assert.rejects(service.checkEvm({ ...BUY, minOut: String(2475n * E18 * 9850n / 10_000n) }, deps), /The price couldn't be checked against 0x: Request failed with status code 429\./);
  assert.equal(sims.length, before, 'no pool simulated for a buy');

  // No pool's sale could be simulated (each refused), or no pool could be read: refused, saying why.
  brings[rkey(routeAero)] = undefined; brings[rkey(route300)] = undefined;
  await assert.rejects(service.checkEvm({ ...SELL, route: routeAero, minOut: String(saleOut) }, deps),
    /couldn't be checked against 0x \(Request failed with status code 429\) or in the coin's pools on the contract's venues \(no pool's sale could be simulated \(Aerodrome: NotChecked\)\)\./);
  await assert.rejects(service.checkEvm({ ...SELL, route: routeAero, minOut: String(saleOut) }, { ...deps, poolsOf: async () => ({ pools: [], unread: ['DexScreener\'s pair 0xab: timeout'] }) }),
    /\(not every pool of it could be read, and the one left out could be the best: DexScreener's pair 0xab: timeout\)/);

  // #238 review (CodeRabbit's proof): six pools, the shallowest paying the most (100 against 82). A seventh, deeper pool
  // paying 82 must not push it out of the reference: every pool found is simulated, so an ask of 81 is refused.
  brings[rkey(routeAero)] = 82n; brings[rkey(route300)] = 82n;
  const more = [];
  for (const fee of [100, 500, 2500]) more.push({ venue: UNI3, fee, tickSpacing: 0, native: false, name: `Uniswap v3 ${fee}` });
  const best = { venue: UNI3, fee: 200, tickSpacing: 0, native: false, name: 'Uniswap v3 200' };
  for (const r of more) brings[rkey(r)] = 82n;
  brings[rkey(best)] = 100n;
  const seventh = { venue: UNI3, fee: 400, tickSpacing: 0, native: false, name: 'Uniswap v3 400' };
  brings[rkey(seventh)] = 82n;
  const six = [...listed.pools, ...more.map((r, i) => ({ ...r, depth: String(BigInt(50 - i) * E18) })), { ...best, depth: '1' }];
  const seven = [{ ...seventh, depth: String(1000n * E18) }, ...six];
  const asked = { route: routeAero };
  await assert.rejects(service.checkEvm({ ...SELL, route: routeAero, minOut: '81' }, { ...deps, poolsOf: async () => ({ pools: six, unread: [] }), fairOut: async () => 90n }),
    /more than 3% under the best the same sale brings in the coin's pools on the contract's venues \(Uniswap v3 200\) \(81 against 100\)/);
  const n7 = sims.length;
  await assert.rejects(service.checkEvm({ ...SELL, ...asked, minOut: '81' }, { ...deps, poolsOf: async () => ({ pools: seven, unread: [] }), fairOut: async () => 90n }),
    /\(Uniswap v3 200\) \(81 against 100\)/, 'the deeper pool paying less doesn\'t lower the bar');
  assert.equal(sims.length - n7, 7, 'all seven pools simulated');
  // A simulation the node didn't answer refuses it: the pool left out could be the best.
  const was = w.s.extra;
  w.s.extra = async (c, to) => { if (to === w.contract && BUD.parseTransaction({ data: c.data }).args[2].fee === 200n) throw new Error('socket hang up'); return was(c, to); };
  await assert.rejects(service.checkEvm({ ...SELL, ...asked, minOut: '81' }, { ...deps, poolsOf: async () => ({ pools: seven, unread: [] }), fairOut: async () => 90n }),
    /\(Uniswap v3 200's sale couldn't be simulated: socket hang up\)/);
  w.s.extra = was;
  brings[rkey(routeAero)] = fairSale; brings[rkey(route300)] = fairSale * 80n / 100n;

  // 0x answering again: its price is the reference once more, and no pool is simulated.
  zeroex.setTransport(async (_path, q) => ({ liquidityAvailable: true, buyAmount: String(BigInt(q.sellAmount) / 2500n), sellAmount: String(q.sellAmount) }));
  const n = sims.length;
  const again = await service.checkEvm({ ...SELL, route: routeAero, minOut: String(saleOut) }, deps);
  assert.match(again.checks.at(-1).source, /0x \(price\)/);
  assert.equal(sims.length, n);
});

test('#238: 0x\'s "too many requests" is asked again at most twice, after the wait 0x names (at most 2 seconds); any other error, and the day\'s own allowance, isn\'t', async t => {
  const zeroex = require('../src/trade/zeroex');
  const slept = [];
  const wasSleep = zeroex.setSleep(async ms => { slept.push(ms); });
  t.after(() => zeroex.setSleep(wasSleep));
  const answers = [];
  let asked = 0;
  const wasTransport = zeroex.setTransport(async () => { asked++; const a = answers.shift(); if (a instanceof Error) throw a; return a; });
  t.after(() => zeroex.setTransport(wasTransport));
  const busy = (after) => Object.assign(new Error('429'), { response: { status: 429, headers: after === undefined ? {} : { 'retry-after': String(after) } } });
  const ok = { liquidityAvailable: true, buyAmount: '7', sellAmount: '1' };
  const q = { chainId: 8453, sellToken: addr(), buyToken: addr(), sellAmount: 1n, indicative: true };

  answers.push(busy(1), busy(5), ok);
  assert.equal((await zeroex.quote(q)).buyAmount, 7n, 'answered on the third ask');
  assert.deepEqual([asked, slept], [3, [1000, 2000]], 'the wait 0x names, at most 2 seconds');

  asked = 0; slept.length = 0;
  answers.push(busy(), busy(), busy(), ok);
  await assert.rejects(zeroex.quote(q), /429/);
  assert.deepEqual([asked, slept], [3, [1000, 1000]], 'given up after two more asks');
  answers.length = 0;

  asked = 0; slept.length = 0;
  answers.push(Object.assign(new Error('500'), { response: { status: 500 } }));
  await assert.rejects(zeroex.quote(q), /500/);
  answers.push(new usage.ProviderLimitError('0x'));
  await assert.rejects(zeroex.quote(q), /0x/);
  assert.deepEqual([asked, slept], [2, []], 'neither asked again');
});

/**
 * The coin checks' sources, stood in at the HTTP layer (axios), as the checks service reads them: GoPlus, the explorer
 * (Etherscan, then Blockscout's public explorer), 0x's price endpoint (the sell-back probe), DexScreener's market (the
 * coin's age) and the RPC (owner() and the ERC-1967 implementation slot). `coins` maps a coin to its profile:
 * { goplus: 'clean' | 'honeypot' | 'down', verified, proxyImpl, rpcDown, owner, mint, ownerDown, slotDown }: `owner` a live
 * owner (otherwise 0x…dead), `mint` a mint function in its source and GoPlus reporting it mintable, `ownerDown` and
 * `slotDown` the RPC not answering owner() or the proxy slot alone. `asked` counts each source's calls.
 */
const abiOf = fns => JSON.stringify(fns.map(f => JSON.parse(ethers.Fragment.from(f).format('json'))));
const ERC20_FNS = ['function transfer(address,uint256) returns (bool)', 'function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)'];
const ERC20_ABI = abiOf(ERC20_FNS);
const MINT_ABI = abiOf([...ERC20_FNS, 'function mint(address,uint256)']);
function coinSources(t, coins) {
  const saved = { get: axios.get, post: axios.post };
  t.after(() => { axios.get = saved.get; axios.post = saved.post; });
  const asked = { goplus: 0, explorer: 0, zeroEx: 0, dexscreener: 0, rpc: 0 };
  axios.get = async (url, opts = {}) => {
    const q = opts.params || {};
    if (url.startsWith('https://api.gopluslabs.io/')) {
      asked.goplus++;
      const token = String(q.contract_addresses).toLowerCase();
      const c = coins.get(token);
      if (!c || c.goplus === 'down') throw Object.assign(new Error('Request failed with status code 429'), { response: { status: 429 } });
      const bad = c.goplus === 'honeypot';
      return { data: { code: 1, result: { [token]: {
        is_honeypot: bad ? '1' : '0', owner_change_balance: bad ? '1' : '0', hidden_owner: bad ? '1' : '0', cannot_sell_all: '0', buy_tax: '0', sell_tax: '0',
        is_mintable: c.mint ? '1' : '0', is_proxy: c.proxyImpl ? '1' : '0', is_blacklisted: '0', holders: [], lp_holders: [],
      } } } };
    }
    if (url === 'https://api.etherscan.io/v2/api' || url === 'https://base.blockscout.com/api') {
      asked.explorer++;
      const c = coins.get(String(q.address || '').toLowerCase());
      if (q.action !== 'getsourcecode' || !c) return { data: { status: '0', message: 'No records found', result: [] } };
      return { data: { status: '1', message: 'OK', result: [c.verified
        ? { SourceCode: 'contract Coin {}', ABI: c.mint ? MINT_ABI : ERC20_ABI, ContractName: 'Coin', Proxy: '0', Implementation: '' }
        : { SourceCode: '', ABI: 'Contract source code not verified', ContractName: '', Proxy: '0', Implementation: '' }] } };
    }
    if (url === 'https://api.0x.org/swap/allowance-holder/price') {
      asked.zeroEx++;
      const selling = coins.has(String(q.sellToken).toLowerCase());
      return { data: selling ? { liquidityAvailable: true, buyAmount: '49000000000000000' }
        : { liquidityAvailable: true, buyAmount: String(1000n * E18), tokenMetadata: { buyToken: { buyTaxBps: '0', sellTaxBps: '0' } } } };
    }
    if (url.startsWith('https://api.dexscreener.com/latest/dex/tokens/')) {
      asked.dexscreener++;
      const token = url.split('/').pop().toLowerCase();
      // Its first pool opened 30 days ago: past Launch Safety's 7 days, so the bundle check isn't run (launches.forTrade).
      return { data: { pairs: [{ chainId: 'base', dexId: 'aerodrome', pairAddress: '0x' + 'de'.repeat(20), pairCreatedAt: Date.now() - 30 * 86400_000,
        liquidity: { usd: 400_000 }, priceUsd: '1', baseToken: { address: token, symbol: 'COIN', name: 'Coin' }, quoteToken: { address: WETH, symbol: 'WETH' } }] } };
    }
    throw new Error(`unexpected GET ${url}`);
  };
  axios.post = async (url, body) => {
    asked.rpc++;
    const word = a => '0x' + String(a).replace(/^0x/, '').toLowerCase().padStart(64, '0');
    const c = coins.get(String(body.params?.[0]?.to || body.params?.[0] || '').toLowerCase());
    if (c?.rpcDown) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    if (body.method === 'eth_call' && body.params[0].data === '0x8da5cb5b') {
      if (c?.ownerDown) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      return { data: { jsonrpc: '2.0', id: 1, result: word(c?.owner || '000000000000000000000000000000000000dead') } };
    }
    if (body.method === 'eth_getStorageAt' && c?.slotDown) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    if (body.method === 'eth_getStorageAt') return { data: { jsonrpc: '2.0', id: 1, result: word(c?.proxyImpl || '0') } };
    return { data: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'execution reverted' } } };
  };
  return asked;
}

test('#238 review: ownership the RPC couldn\'t read is unknown, never renounced: a power the owner may hold keeps its severity, and an owner read is kept when only the proxy slot fails', async t => {
  evmWorld(t);
  Object.assign(env, { serviceRole: 'checks', zeroExApiKey: 'stand-in', etherscanApiKey: 'stand-in' });
  const live = '0x' + '0e'.repeat(20);
  const slotDown = addr(); const ownerDown = addr(); const allDown = addr(); const renounced = addr();
  coinSources(t, new Map([
    [slotDown, { goplus: 'clean', verified: true, mint: true, owner: live, slotDown: true }],
    [ownerDown, { goplus: 'clean', verified: true, mint: true, ownerDown: true }],
    [allDown, { goplus: 'clean', verified: true, mint: true, rpcDown: true }],
    [renounced, { goplus: 'clean', verified: true, mint: true }], // owner() is 0x…dead: answered
  ]));
  const scan = token => require('../src/services/tokenRisk').scanToken({ chain: 'base', token_address: token });
  const mintSev = r => r.flags.find(f => f.id === 'power_mint')?.severity;

  // The owner answered, the proxy slot didn't: the live owner stands (mint stays high), and the scan is still incomplete.
  const a = await scan(slotDown);
  assert.equal(a.checks.ownership.owner, live); assert.equal(a.checks.ownership.renounced, false);
  assert.match(a.checks.ownership.not_checked, /^RPC: /);
  assert.equal(mintSev(a), 'high', 'a live owner\'s mint is high');
  // owner() unread (on its own, or with every read): unknown, so the power is taken as the owner's, high.
  for (const token of [ownerDown, allDown]) {
    const r = await scan(token);
    assert.equal(r.checks.ownership.renounced, null, 'unknown, not renounced');
    assert.match(r.checks.ownership.not_checked, /^RPC: /);
    assert.equal(mintSev(r), 'high');
  }
  // Answered as renounced, with GoPlus still reporting it mintable: lowered to medium (unchanged).
  assert.equal(mintSev(await scan(renounced)), 'medium');
  // And the checks service still refuses each scan the RPC didn't finish.
  for (const token of [slotDown, ownerDown]) {
    const c = await service.coinChecks('base', token);
    assert.equal(c.passed, false);
    assert.match(c.reason, /couldn't run in full \(the RPC \(its owner and whether it can be replaced\): RPC: /);
  }
});

test('CK2-2 (a): the checks service\'s coin check refuses a coin GoPlus couldn\'t check (it no longer passes on 0x\'s probe alone), and an RPC failure is a check that didn\'t run, not "not upgradeable"', async t => {
  const w = evmWorld(t);
  Object.assign(env, { serviceRole: 'checks', zeroExApiKey: 'stand-in', etherscanApiKey: 'stand-in' });
  const honeypot = addr(); const clean = addr(); const quiet = addr(); const proxy = addr(); const proxyRpcDown = addr();
  const impl = '0x' + '1a'.repeat(20);
  const coins = new Map([
    [honeypot, { goplus: 'honeypot', verified: true }],
    [clean, { goplus: 'clean', verified: true }],
    [quiet, { goplus: 'down', verified: true }], // the same coin's profile, GoPlus not answering (429)
    [proxy, { goplus: 'clean', verified: true, proxyImpl: impl }],
    [proxyRpcDown, { goplus: 'clean', verified: true, proxyImpl: impl, rpcDown: true }],
  ]);
  const asked = coinSources(t, coins);

  const refused = await service.coinChecks('base', honeypot);
  assert.equal(refused.passed, false);
  assert.match(refused.reason, /The token check found a critical risk: GoPlus reports a honeypot/);

  // Every source answered: it passes, and its record says so.
  const passed = await service.coinChecks('base', clean);
  assert.equal(passed.passed, true, passed.reason);
  assert.deepEqual(passed.checks.map(c => [c.check, c.ok]), [['token_risk', true], ['bundle', true]]);
  assert.match(passed.checks[0].detail, /GoPlus, the explorer, the RPC and 0x each answered/);

  // GoPlus rate-limited: refused, naming GoPlus and why.
  const quietR = await service.coinChecks('base', quiet);
  assert.equal(quietR.passed, false, 'not passed without GoPlus');
  assert.match(quietR.reason, /The token check couldn't run in full \(GoPlus: GoPlus: Request failed with status code 429\)/);
  assert.deepEqual(quietR.checks.map(c => [c.check, c.ok]), [['token_risk', false]]);

  // An ERC-1967 proxy: flagged high when the RPC answers; when it doesn't, the read is a check that didn't run.
  assert.match((await service.coinChecks('base', proxy)).reason, /a high risk: Its code can be replaced \(a proxy\)/);
  const r = await require('../src/services/tokenRisk').scanToken({ chain: 'base', token_address: proxyRpcDown });
  assert.match(r.checks.ownership.not_checked, /^RPC: /, 'an RPC failure isn\'t read as no proxy');
  const down = await service.coinChecks('base', proxyRpcDown);
  assert.equal(down.passed, false);
  assert.match(down.reason, /couldn't run in full \(the RPC \(its owner and whether it can be replaced\): RPC: /);

  // And the checks service won't sign a buy of the coin GoPlus never vouched for.
  w.s.pools[rkey({ venue: AERO })] = '0x' + 'de'.repeat(20);
  const BUY = { chain: 'base', budgetId: '7', token: quiet, route: { venue: AERO, fee: 0, tickSpacing: 0, native: false }, side: 'buy', amount: String(E18), minOut: '99' };
  await assert.rejects(service.checkEvm(BUY, { provider: w.provider, now: () => NOW, fairOut: async () => 100n, priceZeroEx: async () => 100n }), /couldn't run in full \(GoPlus/);
  assert.ok(asked.goplus >= 4);
});

test('CK2-3: the checks service reads the caller from the one token Cloud Run checked, as the signing service does: X-Serverless-Authorization when sent, and a request carrying both headers is refused', async t => {
  const saved = { ...env };
  t.after(() => Object.assign(env, saved));
  const TRADE = 'rektbull-trade@rektbull.iam.gserviceaccount.com';
  Object.assign(env, { nodeEnv: 'production', checksCaller: TRADE, signerCallers: [TRADE], coinChecksAheadPerHour: 120 });
  const server = await new Promise(resolve => { const s = require('../src/routes/checks').app().listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => server.close());
  const post = headers => fetch(`http://127.0.0.1:${server.address().port}/internal/checks/ahead`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ coins: [] }) });
  // Another principal Cloud Run lets invoke the service: its own real token in X-Serverless-Authorization, the one Cloud
  // Run checks; Authorization an unsigned token naming the trade service, which Cloud Run passes on unchecked.
  const theirs = jwt.sign({ email: 'rektbull-build@rektbull.iam.gserviceaccount.com', email_verified: true }, 'stands for Google\'s signature');
  const forged = jwt.sign({ email: TRADE, email_verified: true }, 'not Google\'s key');
  const trades = jwt.sign({ email: TRADE, email_verified: true }, 'stands for Google\'s signature');
  assert.equal((await post({ authorization: `Bearer ${theirs}` })).status, 403, 'its own token alone is refused');
  const r = await post({ 'x-serverless-authorization': `Bearer ${theirs}`, authorization: `Bearer ${forged}` });
  assert.equal(r.status, 403, 'two tokens: refused');
  assert.deepEqual(await r.json(), { error: 'send one identity token, not two' });
  assert.equal((await post({ 'x-serverless-authorization': `Bearer ${theirs}` })).status, 403, 'the checked token is another account\'s');
  // The trade service's own token, in either header (the one Cloud Run checked).
  assert.equal((await post({ 'x-serverless-authorization': `Bearer ${trades}` })).status, 200);
  assert.equal((await post({ authorization: `Bearer ${trades}` })).status, 200);
  // The signing service refuses the same request, by the same rule.
  const { caller } = require('../src/routes/signer');
  const res = await new Promise(resolve => {
    const headers = { 'x-serverless-authorization': `Bearer ${theirs}`, authorization: `Bearer ${forged}` };
    caller(() => env.signerCallers)({ get: h => headers[h.toLowerCase()] }, { status: code => ({ json: body => resolve({ code, body }) }) }, () => resolve({ code: 'next' }));
  });
  assert.equal(res.code, 403);
});

test('CK2-4: the checks service signs a buy only on a scan at most CHECKS_COIN_SCAN_TTL_SECONDS old: a coin a hint had checked clean that GoPlus now calls a honeypot is refused once that time has passed; and signals have an hourly budget of their own', async t => {
  const w = evmWorld(t);
  Object.assign(env, { serviceRole: 'checks', zeroExApiKey: 'stand-in', etherscanApiKey: 'stand-in', coinChecksAheadPerHour: 120, checksCoinScanTtlSeconds: 1 });
  const coins = new Map([[w.coin, { goplus: 'clean', verified: true }]]);
  const asked = coinSources(t, coins);
  const ahead = require('../src/checks/ahead');
  ahead._reset();
  // The trade service's hint (POST /internal/checks/ahead): a signal's one coin.
  assert.deepEqual(ahead.accept({ coins: [{ chain: 'base', coin: w.coin }], signal: true }), { queued: 1 });
  assert.equal((await service.coinChecks('base', w.coin)).passed, true, 'checked now (the hint\'s run, shared)');
  const goplusCalls = asked.goplus;
  coins.get(w.coin).goplus = 'honeypot'; // the coin's owner switches the trap on; GoPlus now says so
  await new Promise(r => setTimeout(r, 1100)); // past CHECKS_COIN_SCAN_TTL_SECONDS (here 1; 5 minutes by default)
  w.s.pools[rkey({ venue: AERO })] = '0x' + 'de'.repeat(20);
  const BUY = { chain: 'base', budgetId: '7', token: w.coin, route: { venue: AERO, fee: 0, tickSpacing: 0, native: false }, side: 'buy', amount: String(E18), minOut: '99' };
  await assert.rejects(service.checkEvm(BUY, { provider: w.provider, now: () => NOW, fairOut: async () => 100n, priceZeroEx: async () => 100n }), /critical risk: GoPlus reports a honeypot/);
  assert.ok(asked.goplus > goplusCalls, 'GoPlus was asked again');
  assert.equal(env.checksCoinScanTtlSeconds, 1);
  assert.equal(require('../src/config/env').checksCoinScanTtlSeconds, 1);

  // Signals' coins: as many runs an hour as hints get, then none (they used to be unlimited).
  ahead._reset();
  Object.assign(env, { coinChecksAheadPerHour: 2, checksCoinScanTtlSeconds: 300 });
  const signal = () => ahead.accept({ coins: [{ chain: 'base', coin: addr() }], signal: true }).queued;
  assert.deepEqual([signal(), signal(), signal()], [1, 1, 0]);
  assert.equal(ahead.accept({ coins: [{ chain: 'base', coin: addr() }] }).queued, 1, 'hints keep their own runs');
});

test('#238 review: a Solana buy too is checked on a scan at most CHECKS_COIN_SCAN_TTL_SECONDS old, while the sniper\'s own runs keep the scan\'s usual age', async t => {
  Object.assign(env, { serviceRole: 'checks', checksCoinScanTtlSeconds: 300 });
  const dd = require('../src/services/dueDiligence'); const launches = require('../src/services/launches');
  const solLaunches = require('../src/services/solanaLaunches'); const ahead = require('../src/checks/ahead');
  const orig = { quick: dd.quickCheck, forTrade: launches.forTrade, flags: solLaunches.mintFlags, symbol: ahead.symbolOf };
  t.after(() => { dd.quickCheck = orig.quick; launches.forTrade = orig.forTrade; solLaunches.mintFlags = orig.flags; ahead.symbolOf = orig.symbol; });
  const asked = [];
  dd.quickCheck = async q => { asked.push(q); return { incomplete: 'stood in' }; };
  launches.forTrade = async () => ({ risk: 'low', flags: [] });
  solLaunches.mintFlags = async mints => Object.fromEntries(mints.map(m => [m, {}]));
  ahead.symbolOf = async () => 'COIN';
  const mint = 'So1anaMint1111111111111111111111111111111111';
  const r = await service.coinChecks('solana', mint);
  assert.equal(r.passed, false);
  assert.deepEqual(asked.pop(), { chain: 'solana', token: mint, ttl: 300 }, 'the checks service\'s age');
  await require('../src/trade/sniper').checkCoin(mint);
  assert.deepEqual(asked.pop(), { chain: 'solana', token: mint }, 'the sniper\'s own run: the scan\'s usual age');
  // A setting of 0 (a fresh scan for every buy) holds on Solana too, as on EVM (#238 review).
  env.checksCoinScanTtlSeconds = 0;
  await service.coinChecks('solana', mint);
  assert.deepEqual(asked.pop(), { chain: 'solana', token: mint, ttl: 0 }, 'a zero age is kept');
  env.checksCoinScanTtlSeconds = 300;
});

test('#238 review: only a trade\'s sale is protective in the checks service; a hint saying side: sell isn\'t', async t => {
  const TRADE = 'rektbull-trade@rektbull.iam.gserviceaccount.com';
  Object.assign(env, { serviceRole: 'checks', checksCaller: TRADE });
  const ahead = require('../src/checks/ahead');
  const origAccept = ahead.accept; const origEvm = service.checkEvm;
  t.after(() => { ahead.accept = origAccept; service.checkEvm = origEvm; });
  const seen = [];
  ahead.accept = () => { seen.push(['ahead', usage.isProtective()]); return { queued: 0 }; };
  service.checkEvm = async b => { seen.push([`evm ${b.side}`, usage.isProtective()]); return {}; };
  const server = await new Promise(resolve => { const s = require('../src/routes/checks').app().listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => server.close());
  const token = jwt.sign({ email: TRADE, email_verified: true }, 'stands for Google\'s signature');
  const post = (path, body) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) })
    .then(res => assert.equal(res.status, 200));
  await post('/internal/checks/ahead', { coins: [], side: 'sell' });
  await post('/internal/checks/evm', { side: 'sell' });
  await post('/internal/checks/evm', { side: 'buy' });
  assert.deepEqual(seen, [['ahead', false], ['evm sell', true], ['evm buy', false]]);
});

/** DexScreener's pairs for a coin (the pools finder's list), restored afterwards. */
function listedPairs(t, list) {
  const orig = dexs.tokenPairs;
  t.after(() => { dexs.tokenPairs = orig; });
  dexs.tokenPairs = async () => list;
}

test('CK2-5: a pair that can\'t keep a coin off 0x no longer does: an empty v4 pool the PositionManager doesn\'t know (read from its id alone) and 13 dust pairs on another DEX; a deep v4 pool whose key can\'t be read still does', async t => {
  const w = evmWorld(t);
  const PM = new ethers.Interface(['function poolKeys(bytes25) view returns (address, address, uint24, int24, address)']);
  const POOL = new ethers.Interface(['function factory() view returns (address)']);
  const otherFactory = '0x' + '99'.repeat(20);
  const v4 = {};
  w.s.extra = async (c, to) => {
    // Uniswap's PositionManager knows no pool made straight on the PoolManager (its key is never stored there).
    if (to === pools.V4_POSITIONS.base) return PM.encodeFunctionResult('poolKeys', [ethers.ZeroAddress, ethers.ZeroAddress, 0, 0, ethers.ZeroAddress]);
    const f = baseFactories(c, to, v4);
    if (f !== undefined) return f;
    if (POOL.getFunction('factory').selector === c.data.slice(0, 10)) return POOL.encodeFunctionResult('factory', [otherFactory]); // a pair on a DEX the contract doesn't have
    return undefined;
  };
  const deps = { provider: w.provider, now: () => NOW, coinCheck: async () => ({ passed: true, checks: [] }), fairOut: async () => 100n,
    depthOf: async () => ({ ok: true, haveUsd: 1e6, wantUsd: 2500 }), quoteZeroEx: zeroExQuote(100n), keep: async () => {} };
  const BUY = { chain: 'base', budgetId: '7', token: w.coin, route: zx.ROUTE, side: 'buy', amount: String(E18), minOut: '99' };
  // No pair: a 0x-only coin, bought through 0x.
  listedPairs(t, []);
  assert.ok((await service.checkEvm(BUY, deps)).signature, 'bought through 0x');
  // Anyone opens a hookless v4 pool for it straight on the PoolManager, with nothing in it (ZX-3's empty pool), and
  // DexScreener lists it: its depth, read from its id, is 0 whatever its key, so the coin is still bought through 0x.
  const id = ethers.keccak256(ethers.toUtf8Bytes('an empty v4 pool')).toLowerCase();
  dexs.tokenPairs = async () => [{ dex: 'uniswap', labels: ['v4'], pair: id, base: w.coin, quote: WETH, liquidity_usd: 0 }];
  assert.ok((await service.checkEvm(BUY, deps)).signature, 'an empty v4 pool doesn\'t keep it off 0x');
  // The same pool with 2 WETH in it at a price of 1 (over the budget's 1 WETH, either way round): still unread.
  const slot = BigInt(ethers.keccak256(ethers.concat([id, ethers.toBeHex(6n, 32)])));
  v4[ethers.toBeHex(slot, 32)] = 1n << 96n; v4[ethers.toBeHex(slot + 3n, 32)] = 2n * E18;
  await assert.rejects(service.checkEvm(BUY, deps), /Not every pool of it could be read, so it isn't bought through 0x: .*PositionManager doesn't know the pool/);
  // 13 dust pairs on a DEX the contract doesn't have: dropped by their factory.
  dexs.tokenPairs = async () => Array.from({ length: 13 }, (_, i) => ({ dex: 'baseswap', labels: [], pair: '0x' + (i + 16).toString(16).repeat(20), base: w.coin, quote: WETH, liquidity_usd: 1 }));
  assert.ok((await service.checkEvm(BUY, deps)).signature, 'another DEX\'s dust pairs don\'t keep it off 0x');
});

test('CK2-7: a deep Uniswap v3 pool at Base\'s 0.02% tier that DexScreener doesn\'t list is found (every tier a v3 factory may enable is asked), so the coin is bought there, not through 0x', async t => {
  const w = evmWorld(t);
  const deep = '0x' + 'd2'.repeat(20);
  const route200 = { venue: UNI3, fee: 200, tickSpacing: 0, native: false };
  w.s.pools[rkey(route200)] = deep; // 1,000 WETH deep (below), the budget's depth is 1 WETH
  const POOL = new ethers.Interface(['function factory() view returns (address)', 'function fee() view returns (uint24)', 'function token0() view returns (address)', 'function slot0() view returns (uint160)', 'function liquidity() view returns (uint128)']);
  w.s.extra = async (c, to) => {
    const f0 = baseFactories(c, to);
    if (f0 !== undefined) return f0;
    if (to !== deep) return undefined;
    const f = POOL.parseTransaction({ data: c.data });
    const v = { factory: [P.venues[UNI3 - 1].factory], fee: [200], token0: [WETH], slot0: [1n << 96n], liquidity: [1000n * E18] }[f.name];
    return POOL.encodeFunctionResult(f.name, v);
  };
  const deps = { provider: w.provider, now: () => NOW, coinCheck: async () => ({ passed: true, checks: [] }), fairOut: async () => 100n,
    depthOf: async () => ({ ok: true, haveUsd: 1e6, wantUsd: 2500 }), quoteZeroEx: zeroExQuote(100n), keep: async () => {} };
  const BUY = { chain: 'base', budgetId: '7', token: w.coin, route: zx.ROUTE, side: 'buy', amount: String(E18), minOut: '99' };
  assert.equal(dexTx.candidates('base', WETH).some(r => r.venue === UNI3 && r.fee === 200), false, 'not one of the usual tiers');
  assert.ok(pools.ALL_V3_FEES.includes(200));
  listedPairs(t, []); // a new pool DexScreener hasn't listed yet
  await assert.rejects(service.checkEvm(BUY, deps), /Uniswap v3 has a pool for this coin and the budget's quote, at least the budget's depth/);
  assert.equal(w.s.calls.includes(deep), true, 'the deep pool was found and read');
});

/* ── With the database (TEST_DATABASE_URL) ── */

let migrated = false;
let dbPool = null;
async function database(t) {
  env.databaseUrl = DB;
  const db = require('../src/config/db');
  dbPool = db.getPool();
  if (!migrated) {
    await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await require('../src/config/migrate').migrate();
    migrated = true;
  }
  t.after(() => { env.databaseUrl = ''; });
  return db;
}
test.after(async () => { if (dbPool) await dbPool.end(); });

test('CK2-2 (b): rows another service writes in admin_settings (the database every service shares) no longer switch GoPlus, the explorer or the RPC off for the checks service; and a refusal for a source that didn\'t run is recorded naming it', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const w = evmWorld(t);
  const db = await database(t);
  Object.assign(env, { databaseUrl: DB, serviceRole: 'checks', zeroExApiKey: 'stand-in', etherscanApiKey: 'stand-in' });
  await db.query('DELETE FROM admin_settings');
  const settings = require('../src/admin/settings');
  settings.reset();
  t.after(async () => { await dbPool.query('DELETE FROM admin_settings').catch(() => {}); settings.reset(); });
  const impl = '0x' + '1a'.repeat(20);
  // Each coin: GoPlus calls it a honeypot whose owner can change balances, its source isn't verified, and it is an
  // ERC-1967 proxy. A fresh one per step.
  const trap = () => ({ goplus: 'honeypot', verified: false, proxyImpl: impl });
  const [a, b, c, d, e] = [addr(), addr(), addr(), addr(), addr()];
  const coins = new Map([[a, trap()], [b, trap()], [c, trap()], [d, trap()], [e, { goplus: 'down', verified: true }]]);
  coinSources(t, coins);
  const off = async names => {
    for (const n of names) await db.query('INSERT INTO admin_settings (key, value, updated_by) VALUES ($1, $2, $3)', [`provider:${n}`, JSON.stringify({ off: true }), 'the trade service\'s database user']);
    settings.reset(); await settings.fresh();
  };

  assert.match((await service.coinChecks('base', a)).reason, /critical risk: GoPlus reports a honeypot/);
  await off(['goplus']);
  assert.match((await service.coinChecks('base', b)).reason, /critical risk: GoPlus reports a honeypot/, 'GoPlus still asked');
  await off(['etherscan', 'blockscout', 'blockscout-public']);
  assert.match((await service.coinChecks('base', c)).reason, /critical risk: GoPlus reports a honeypot/);
  await off(['rpc']);
  const still = await service.coinChecks('base', d);
  assert.equal(still.passed, false, 'a honeypot, unverified, upgradeable coin is refused whatever the shared database says');
  assert.equal(usage.adminFor('goplus').off, undefined, 'the checks service takes no switch from admin_settings');
  assert.equal(settings.get('provider:goplus').off, true, 'though the row is there (the other services honor it)');

  // GoPlus really down: the buy is refused, and the record names the source that didn't run.
  w.s.pools[rkey({ venue: AERO })] = '0x' + 'de'.repeat(20);
  const BUY = { chain: 'base', budgetId: '7', token: e, route: { venue: AERO, fee: 0, tickSpacing: 0, native: false }, side: 'buy', amount: String(E18), minOut: '99' };
  await assert.rejects(service.checkEvm(BUY, { provider: w.provider, now: () => NOW, fairOut: async () => 100n, priceZeroEx: async () => 100n }), /couldn't run in full \(GoPlus/);
  const { rows: [rec] } = await db.query(`SELECT verdict, reason, checks FROM check_decisions WHERE coin = $1 ORDER BY id DESC LIMIT 1`, [e]);
  assert.equal(rec.verdict, 'refused');
  assert.match(rec.reason, /GoPlus: GoPlus: Request failed with status code 429/);
  assert.ok(rec.checks.some(x => x.check === 'token_risk' && x.ok === false && /GoPlus/.test(x.detail)));
});

test('CK2-6 (open until the checks service has a database role and schema of its own, docs/DEPLOY.md): a row another service writes in check_decisions makes the checks service sign a 0x sale of a position bought in a pool, held to 1.5% of its own 0x quote', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const w = evmWorld(t);
  const db = await database(t);
  env.databaseUrl = DB;
  const openedAt = Math.floor(Date.now() / 1000) - 60;
  w.s.position.openedAt = openedAt; // the position, bought in Aerodrome's pool a minute ago
  const SELL = { chain: 'base', budgetId: '7', token: w.coin, route: zx.ROUTE, side: 'sell', owner: w.owner, amount: String(1000n * E18), minOut: '99' };
  const deps = { provider: w.provider, now: () => NOW, fairOut: async () => 100n, quoteZeroEx: zeroExQuote(100n) };
  await assert.rejects(service.checkEvm(SELL, deps), /Only a position bought through 0x sells through 0x/);
  // The trade service's database user (rektbull-database-url, the same as the checks service's) writes the record.
  await db.query(`INSERT INTO check_decisions (chain, side, target, coin, venue, pool, amount, min_out, verdict, checks, deadline, created_at)
    VALUES ('base', 'buy', '7', $1, '0x', '0x', 1, 1, 'signed', '[]', $2::bigint, to_timestamp($3::float8))`, [w.coin, openedAt, openedAt]);
  const r = await service.checkEvm(SELL, deps);
  assert.ok(r.signature, 'signed: a 0x sale of a position no 0x buy opened');
  assert.ok(r.checks.some(c => c.check === 'bought_via_0x' && /opened by a buy through 0x this service signed/.test(c.detail)));
});

test('CK2-8: an RPC error in the checks service goes back without its URL or the API key in it, and neither reaches the position\'s last error, which GET /v1/dex/budgets shows the user, nor the record', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const w = evmWorld(t);
  const db = await database(t);
  const KEY = 'checks-rpc-SECRET-KEY-123';
  const node = http.createServer((_q, res) => { res.writeHead(401); res.end('unauthorized'); });
  await new Promise(resolve => node.listen(0, '127.0.0.1', resolve));
  const savedRpc = process.env.RPC_URLS_BASE;
  t.after(() => { node.close(); if (savedRpc === undefined) delete process.env.RPC_URLS_BASE; else process.env.RPC_URLS_BASE = savedRpc; service._setEvmProvider(null); });
  // The checks service's own RPC (RPC_URLS_BASE, its first), whose key is in the URL as with most RPC providers.
  process.env.RPC_URLS_BASE = `http://127.0.0.1:${node.address().port}/v2/${KEY}`;
  service._setEvmProvider(null);

  // In one process the trade service calls it directly (checks/client.js); over HTTP the 503's body says the same.
  const exec = '0x' + 'e1'.repeat(20);
  Object.assign(env, { databaseUrl: DB, serviceRole: 'all', checksServiceUrl: '', dexBudgetsEnabled: true, memeBudgetsExecutor: exec });
  const SELL = { chain: 'base', budgetId: '7', token: w.coin, route: { venue: AERO, fee: 0, tickSpacing: 0, native: false }, side: 'sell', owner: w.owner, amount: '1', minOut: '1' };
  await assert.rejects(require('../src/checks/client').evm(SELL), err => !err.message.includes(KEY) && !/127\.0\.0\.1/.test(err.message) && /The checks couldn't run/.test(err.message));

  // The trade service's exit pass: a position its copied wallet sold, the sale's simulation sent to the checks service.
  const budgets = require('../src/trade/dexBudgets');
  const owner = w.owner.toLowerCase();
  const { rows: [acct] } = await db.query(`INSERT INTO accounts (wallet) VALUES ($1) RETURNING id`, [owner]);
  const { rows: [b] } = await db.query(`INSERT INTO dex_budgets (account_id, chain, contract, budget_id, owner, executor, checker, quote, quote_symbol, quote_decimals, per_trade, period_max, period_secs, max_buys, total_max, max_mcap, min_liquidity, max_impact_bps, max_loss_bps, valid_until, state)
    VALUES ($1, 'base', $2, 7, $3, $4, $5, $6, 'WETH', 18, $7, $7, 86400, 5, $7, $7, $7, 500, 5000, now() + interval '7 days', 'open') RETURNING id`,
  [acct.id, w.contract, owner, exec, env.dexBudgetsChecker, WETH, String(E18)]);
  await db.query(`INSERT INTO dex_budget_positions (budget_id, account_id, chain, owner, token, decimals, route, quote, cost, amount, sell_requested)
    VALUES ($1, $2, 'base', $3, $4, 18, $5, $6, $7, $8, 'the wallet it copied sold')`, [b.id, acct.id, owner, w.coin, JSON.stringify({ venue: AERO, fee: 0, tickSpacing: 0, native: false }), WETH, String(E18 / 10n), String(1000n * E18)]);
  // The trade service's own chain (its provider): the position as the contract holds it.
  marketPrices(t);
  budgets._setProvider(() => w.provider);
  budgets._setExecutor(async () => ({ address: exec, signer: null }));
  t.after(() => { budgets._setProvider(null); budgets._setExecutor(null); });
  w.s.position.openedAt = Math.floor(Date.now() / 1000) - 60;
  assert.equal(await budgets.exits(budgets.config()), 0, 'nothing sold');
  const view = await budgets.list({ id: acct.id });
  assert.equal(view.positions.length, 1);
  assert.ok(view.positions[0].last_error, 'the sale waits, with its reason');
  assert.equal(view.positions[0].last_error.includes(KEY), false, `no key on the user's budget screen: ${view.positions[0].last_error}`);
  assert.match(view.positions[0].last_error, /a sale wasn't signed|couldn't check it|The checks couldn't run/);
  const { rows: recs } = await db.query(`SELECT reason FROM check_decisions WHERE reason IS NOT NULL`);
  assert.ok(recs.length > 0);
  assert.equal(recs.some(r => r.reason.includes(KEY)), false, 'nor in the record');
  // Text with a URL or a key in it, wherever it comes from, is scrubbed before it's kept for the screen.
  const { scrubUrls } = require('../src/lib/scrubUrls');
  assert.equal(scrubUrls(`bad response (info={ "requestUrl": "https://base.example/v2/${KEY}" }) key=${KEY}`), 'bad response (info={ "requestUrl": "[URL]" }) key=[key]');
});

test('CK2-9: the room kept for exits (#217, #225) reaches the checks service: its reads for a sale are protective there, so once its other reads (the trade service\'s hints among them) reach the reserve, a sale is still signed, over HTTP as in one process', async t => {
  const w = evmWorld(t);
  const TRADE = 'rektbull-trade@rektbull.iam.gserviceaccount.com';
  // A daily limit for DexScreener on the checks service (PROVIDER_DAILY_LIMITS there, or the admin panel's "Limit a
  // day", which it reads from admin_settings): 10, so ordinary calls stop at 9 and exits are never refused.
  Object.assign(env, { serviceRole: 'checks', zeroExApiKey: 'stand-in', etherscanApiKey: 'stand-in', coinChecksAheadPerHour: 120, providerDailyLimits: { dexscreener: 10 }, checksCaller: TRADE });
  usage._counts.clear();
  t.after(() => usage._counts.clear());
  const orig = { usd: prices.usdPrice, get: axios.get };
  t.after(() => { prices.usdPrice = orig.usd; });
  prices.usdPrice = async () => 2500;
  const hinted = Array.from({ length: 9 }, () => addr());
  const realPost = axios.post;
  const asked = coinSources(t, new Map(hinted.map(c => [c, { goplus: 'clean', verified: true }])));
  const rpcPost = axios.post; // the coin checks' RPC, stood in; the trade service's request to the checks service goes out
  axios.post = (url, ...rest) => (String(url).startsWith('http://127.0.0.1:') ? realPost(url, ...rest) : rpcPost(url, ...rest));
  // DexScreener's price API (the checks service's own price for a trade) and Google's metadata server (the trade
  // service's ID token), on top of the coin checks' sources.
  const inner = axios.get;
  axios.get = async (url, opts) => {
    if (url.startsWith('https://api.dexscreener.com/tokens/v1/base/')) {
      const token = url.split('/').pop().toLowerCase();
      return { data: [{ chainId: 'base', baseToken: { address: token, symbol: 'C' }, quoteToken: { address: WETH, symbol: 'WETH' }, priceUsd: '1', liquidity: { usd: 400_000 }, pairAddress: '0x' + 'de'.repeat(20) }] };
    }
    if (url.startsWith('http://metadata.google.internal/')) return { data: jwt.sign({ email: TRADE, email_verified: true }, 'stands for Google\'s signature') };
    return inner(url, opts);
  };
  service._setEvmProvider(() => w.provider);
  t.after(() => service._setEvmProvider(null));
  w.s.pools[rkey({ venue: AERO })] = '0x' + 'de'.repeat(20);

  // The trade service's hints: 9 coins its followed wallets bought, each checked here (its market read from DexScreener).
  const ahead = require('../src/checks/ahead');
  ahead._reset();
  for (const c of hinted) ahead.accept({ coins: [{ chain: 'base', coin: c }], signal: true });
  for (const c of hinted) await service.coinChecks('base', c);
  assert.equal(usage.countToday('dexscreener'), 9, 'the day\'s ordinary reads have reached the reserve');
  assert.equal(asked.dexscreener, 9);

  // An exit now: the trade service runs it inside usage.protective (dexBudgets.tick), and asks the checks service.
  const server = await new Promise(resolve => { const s = require('../src/routes/checks').app().listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => server.close());
  require('../src/checks/client')._reset();
  const client = require('../src/checks/client');
  // (The refused sale caches no price, so the second reads DexScreener again.)
  const sale = () => ({ chain: 'base', budgetId: '7', token: w.coin, route: { venue: AERO, fee: 0, tickSpacing: 0, native: false }, side: 'sell', owner: w.owner, amount: String(1000n * E18), minOut: String(396n * 10n ** 15n * 985n / 1000n) });
  // 0x's price for the sale (the checks service's reference in a pool, CK2-1): the market's.
  zeroExPrices(t, q => BigInt(q.sellAmount) / 2500n);
  // As deployed: the checks service is its own Cloud Run service, reached over HTTP. The protective mark is per process
  // and doesn't go with the request, so the checks service sets it itself for a sale: signed.
  Object.assign(env, { checksServiceUrl: `http://127.0.0.1:${server.address().port}`, serviceRole: 'trade' });
  const overHttp = await usage.protective(() => client.evm(sale()));
  assert.ok(overHttp.signature, 'signed over HTTP');
  assert.ok(usage.countToday('dexscreener') >= 10, 'past the ordinary reads\' share: the sale\'s read was protective');
  // An ordinary read there is still refused at the reserve.
  await assert.rejects(require('../src/providers/usage').track('dexscreener', async () => 1), /except what's kept for exits|free-plan allowance/);
  // In one process running every role (development, the tests), the same call is signed too.
  Object.assign(env, { checksServiceUrl: '', serviceRole: 'all' });
  const r = await usage.protective(() => client.evm(sale()));
  assert.ok(r.signature, 'signed when the checks service runs in the trade service\'s own process');
});
