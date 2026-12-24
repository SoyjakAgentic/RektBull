/**
 * A coin's pools on the DEX Budgets contract's venues (src/trade/dexBudgetPools.js), read as the 0x audit's ZX-2 and
 * ZX-3 fixes need: found at any fee tier or tick spacing (the venues' usual settings and every pair DexScreener lists,
 * read onchain), each confirmed by the contract's lookup, with its depth as the contract measures it; a pair that can't
 * be read reported, never taken for no pool. And where a budget's copy buys: a pool at least its depth, else 0x.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

process.env.DATABASE_URL = '';
const env = require('../src/config/env');
const params = require('../src/trade/dexBudgetParams');
const tx = require('../src/trade/dexBudgetTx');
const pools = require('../src/trade/dexBudgetPools');
const realTokenPairs = require('../src/providers/dexscreener').tokenPairs; // before a test stands in for it
const { standIn, CONTRACT } = require('./helpers/dexBudgetChain');

const P = params.PARAMS.base;
const WETH = P.wrapped.toLowerCase();
const USDC = P.stableQuotes[0].toLowerCase();
const venue = name => params.venueId('base', name);
const Q96 = 1n << 96n;
const POOL = new ethers.Interface(['function factory() view returns (address)', 'function fee() view returns (uint24)', 'function tickSpacing() view returns (int24)', 'function token0() view returns (address)', 'function getReserves() view returns (uint256, uint256)', 'function stableSwap() view returns (bool)', 'function slot0() view returns (uint160)', 'function globalState() view returns (uint160)', 'function liquidity() view returns (uint128)']);
const LOOKUP = new ethers.Interface(['function poolOf(address token, address quote, (uint8 venue, uint24 fee, int24 tickSpacing, bool native) r) view returns (address)']);
const PM = new ethers.Interface(['function poolKeys(bytes25) view returns (address, address, uint24, int24, address)']);

/** A chain with these pools: { address: { factory, fee, tickSpacing, token0, reserves, sqrtP, liquidity, stable, fails } }. */
function chainWith({ pools: at = {}, lookup = {}, keys = {} }) {
  return { call: async c => {
    const to = c.to.toLowerCase();
    if (to === CONTRACT) {
      const [token, quote, r] = LOOKUP.decodeFunctionData('poolOf', c.data);
      return LOOKUP.encodeFunctionResult('poolOf', [lookup[`${String(token).toLowerCase()}:${String(quote).toLowerCase()}:${pools.keyOf({ venue: Number(r.venue), fee: Number(r.fee), tickSpacing: Number(r.tickSpacing), native: r.native })}`] || ethers.ZeroAddress]);
    }
    if (to === pools.V4_POSITIONS.base) {
      const id = PM.decodeFunctionData('poolKeys', c.data)[0].toLowerCase();
      const k = Object.entries(keys).find(([full]) => full.startsWith(id))?.[1];
      return PM.encodeFunctionResult('poolKeys', k || [ethers.ZeroAddress, ethers.ZeroAddress, 0, 0, ethers.ZeroAddress]);
    }
    const p = at[to];
    if (!p) throw Object.assign(new Error('execution reverted'), { code: 'CALL_EXCEPTION' });
    if (p.fails) throw new Error('RPC timeout');
    const f = POOL.parseTransaction({ data: c.data });
    const out = v => POOL.encodeFunctionResult(f.name, v);
    switch (f.name) {
      case 'factory': if (!p.factory) throw Object.assign(new Error('execution reverted'), { code: 'CALL_EXCEPTION' }); return out([p.factory]);
      case 'fee': return out([p.fee]);
      case 'tickSpacing': return out([p.tickSpacing]);
      case 'token0': return out([p.token0]);
      case 'getReserves': return out(p.reserves);
      case 'stableSwap': if (p.stable === undefined) return '0x'; return out([p.stable]);
      case 'slot0': case 'globalState': return out([p.sqrtP]);
      case 'liquidity': return out([p.liquidity]);
      default: throw new Error(`unexpected ${f.name}`);
    }
  } };
}

test('found at any fee tier or tick spacing from DexScreener\'s pairs, each confirmed by the contract\'s lookup, with its depth; hooked and other DEXes\' pools left out; what can\'t be read reported', async () => {
  const coin = '0x' + 'c3'.repeat(20);
  const v3 = '0x' + '31'.repeat(20); const slip = '0x' + '32'.repeat(20); const other = '0x' + '33'.repeat(20); const noFactory = '0x' + '34'.repeat(20); const usdcPool = '0x' + '35'.repeat(20);
  const v4 = venue('Uniswap v4');
  const [c0, c1] = BigInt(coin) < BigInt(WETH) ? [coin, WETH] : [WETH, coin];
  const key = (fee, tick, hooks = ethers.ZeroAddress, a = c0, b = c1) => [a, b, fee, tick, hooks];
  const idOf = k => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'address', 'uint24', 'int24', 'address'], k)).toLowerCase();
  const plain = key(8000, 80); const hooked = key(3000, 60, '0x' + '44'.repeat(20)); const unknown = idOf(key(7000, 70));
  const native = key(2690, 54, ethers.ZeroAddress, ethers.ZeroAddress, coin);
  const pairs = [
    { dex: 'uniswap', labels: ['v3'], pair: v3, base: coin, quote: WETH, liquidity_usd: 900 }, // Uniswap v3 at 0.02%: not a usual tier
    { dex: 'aerodrome', labels: [], pair: slip, base: WETH, quote: coin, liquidity_usd: 800 }, // Slipstream at tick spacing 80; the coin on the quote side
    { dex: 'baseswap', labels: [], pair: other, base: coin, quote: WETH, liquidity_usd: 700 }, // another DEX's factory
    { dex: 'odd', labels: [], pair: noFactory, base: coin, quote: WETH, liquidity_usd: 600 }, // no factory() at all
    { dex: 'uniswap', labels: ['v3'], pair: usdcPool, base: coin, quote: USDC, liquidity_usd: 500 }, // another quote asset: not asked
    { dex: 'uniswap', labels: ['v4'], pair: idOf(plain), base: coin, quote: WETH, liquidity_usd: 400 },
    { dex: 'uniswap', labels: ['v4'], pair: idOf(hooked), base: coin, quote: WETH, liquidity_usd: 300 },
    { dex: 'uniswap', labels: ['v4'], pair: idOf(native), base: coin, quote: ethers.ZeroAddress, liquidity_usd: 200 },
    { dex: 'uniswap', labels: ['v4'], pair: unknown, base: coin, quote: WETH, liquidity_usd: 100 },
  ];
  const at = {
    [v3]: { factory: P.venues[venue('Uniswap v3') - 1].factory, fee: 200, token0: WETH, sqrtP: Q96, liquidity: 5n * 10n ** 18n },
    [slip]: { factory: P.venues[venue('Aerodrome Slipstream') - 1].factory, tickSpacing: 80, token0: coin, sqrtP: 2n * Q96, liquidity: 10n ** 18n },
    [other]: { factory: '0x' + '99'.repeat(20) },
    [noFactory]: {},
    [usdcPool]: { fails: true },
  };
  const lookup = {
    [`${coin}:${WETH}:${pools.keyOf({ venue: venue('Uniswap v3'), fee: 200 })}`]: v3,
    [`${coin}:${WETH}:${pools.keyOf({ venue: venue('Aerodrome Slipstream'), tickSpacing: 80 })}`]: slip,
    [`${coin}:${WETH}:${pools.keyOf({ venue: v4, fee: 8000, tickSpacing: 80 })}`]: P.venues[v4 - 1].factory,
    [`${coin}:${WETH}:${pools.keyOf({ venue: v4, fee: 2690, tickSpacing: 54, native: true })}`]: P.venues[v4 - 1].factory,
  };
  const keys = { [idOf(plain)]: plain, [idOf(hooked)]: hooked, [idOf(native)]: native };
  const provider = chainWith({ pools: at, lookup, keys });
  // The v4 pools' state, read from the PoolManager: give it a price of 1 and some liquidity.
  const manager = P.venues[v4 - 1].factory.toLowerCase();
  const MANAGER = new ethers.Interface(['function extsload(bytes32) view returns (bytes32)']);
  const words = {};
  for (const [r, liq] of [[{ fee: 8000, tickSpacing: 80, native: false }, 3n * 10n ** 18n], [{ fee: 2690, tickSpacing: 54, native: true }, 10n ** 17n]]) {
    const slot = BigInt(ethers.keccak256(ethers.concat([tx.v4PoolId(coin, WETH, r), ethers.toBeHex(6n, 32)])));
    words[ethers.toBeHex(slot, 32)] = Q96; words[ethers.toBeHex(slot + 3n, 32)] = liq;
  }
  const call = provider.call;
  provider.call = async c => (c.to.toLowerCase() === manager ? MANAGER.encodeFunctionResult('extsload', [ethers.toBeHex(words[MANAGER.decodeFunctionData('extsload', c.data)[0].toLowerCase()] ?? 0n, 32)]) : call(c));

  const got = await pools.listedPools({ chain: 'base', provider, contract: CONTRACT, token: coin, quote: WETH, pairs });
  const byName = Object.fromEntries(got.pools.map(r => [`${r.name}:${r.fee}:${r.tickSpacing}:${r.native}`, r]));
  // Uniswap v3 at 0.02%: the quote is token0, so its depth is L / sqrtP (at a price of 1, L).
  assert.equal(byName['Uniswap v3:200:0:false'].depth, String(5n * 10n ** 18n));
  // Slipstream at 80, the coin token0: L * sqrtP / Q96 (sqrtP 2).
  assert.equal(byName['Aerodrome Slipstream:0:80:false'].depth, String(2n * 10n ** 18n));
  assert.equal(byName['Uniswap v4:8000:80:false'].depth, String(3n * 10n ** 18n));
  assert.equal(byName['Uniswap v4:8000:80:false'].v4Id, idOf(plain));
  assert.equal(byName['Uniswap v4:2690:54:true'].depth, String(10n ** 17n), 'in the native coin, when the quote is WETH');
  assert.equal(got.pools.length, 4, 'no hooked pool, no other DEX\'s');
  assert.deepEqual(got.pools.map(r => r.depth), [...got.pools.map(r => r.depth)].sort((a, b) => (BigInt(b) > BigInt(a) ? 1 : -1)), 'deepest first');
  // The v4 pool whose key Uniswap's PositionManager doesn't know: unread, never taken for no pool.
  assert.equal(got.unread.length, 1);
  assert.match(got.unread[0], new RegExp(`${unknown}: its settings can't be read \\(Uniswap's PositionManager doesn't know the pool\\)`));

  // DexScreener not answering: reported, and the venues' usual settings still asked.
  const bad = await pools.listedPools({ chain: 'base', provider, contract: CONTRACT, token: coin, quote: WETH, pairsOf: async () => { throw new Error('HTTP 429'); } });
  assert.match(bad.unread[0], /DexScreener couldn't list its pairs \(HTTP 429\)/);
  // Every fee tier a v3 factory may have enabled is asked too (the checks audit, CK2-7): the 0.02% pool is found without
  // DexScreener; the others, at unusual tick spacings and v4 keys, aren't.
  assert.deepEqual(bad.pools.map(r => `${r.name}:${r.fee}`), ['Uniswap v3:200']);
  // A pool DexScreener lists whose reads fail (an RPC error, not a revert): reported.
  at[v3].fails = true;
  const flaky = await pools.listedPools({ chain: 'base', provider, contract: CONTRACT, token: coin, quote: WETH, pairs: pairs.slice(0, 1) });
  assert.match(flaky.unread[0], /pair 0x3131.*RPC timeout/);
  // More pairs than it reads: the rest are unread, never taken for no pool.
  const many = Array.from({ length: pools.MAX_PAIRS + 2 }, (_, i) => ({ pair: '0x' + (i + 1).toString(16).padStart(2, '0').repeat(20), base: coin, quote: WETH, liquidity_usd: 100 - i }));
  const lots = await pools.listedPools({ chain: 'base', provider, contract: CONTRACT, token: coin, quote: WETH, pairs: many });
  assert.ok(lots.unread.some(u => u === `2 of its pairs past the ${pools.MAX_PAIRS} deepest weren't read`), JSON.stringify(lots.unread));
  // Robinhood Chain lists no PositionManager: a v4 pair there is unread.
  await assert.rejects(pools.v4Route({ chain: 'robinhood', provider, id: idOf(plain), token: coin, quote: WETH }), /no Uniswap v4 PositionManager is listed for this chain/);
});

test('the depth as the contract measures it: a v2 pool\'s quote reserve (either side), nothing for a Camelot stable pair, a concentrated pool\'s virtual reserve', async () => {
  const coin = '0x' + 'c4'.repeat(20); const v2 = '0x' + '41'.repeat(20); const cam = '0x' + '42'.repeat(20);
  const provider = chainWith({ pools: {
    [v2]: { token0: coin, reserves: [7n, 11n] },
    [cam]: { token0: WETH, reserves: [5n, 9n], stable: true },
  } });
  assert.equal(await pools.depthOf({ chain: 'base', provider, route: { venue: venue('Uniswap v2') }, pool: v2, token: coin, quote: WETH }), 11n, 'the quote is token1');
  const arb = params.PARAMS.arbitrum;
  const camelot = arb.venues.findIndex(v => v.name === 'Camelot v2') + 1;
  assert.equal(await pools.depthOf({ chain: 'arbitrum', provider, route: { venue: camelot }, pool: cam, token: coin, quote: arb.wrapped.toLowerCase() }), null, 'a stable pair: the contract doesn\'t trade there');
});

test('where a budget\'s copy buys: a pool at least its depth (the copied wallet\'s first), else through 0x with a 0x API key, else nothing; a pool that couldn\'t be read keeps it off 0x (ZX-3)', async t => {
  const budgets = require('../src/trade/dexBudgets');
  require('../src/providers/dexscreener').tokenPairs = async () => [];
  const chain = standIn('base');
  budgets._setProvider(() => chain.provider());
  const saved = env.zeroExApiKey;
  t.after(() => { budgets._setProvider(null); env.zeroExApiKey = saved; });
  const UNIV2 = { venue: venue('Uniswap v2'), fee: 0, tickSpacing: 0, native: false };
  const AERO = { venue: venue('Aerodrome'), fee: 0, tickSpacing: 0, native: false };
  const coin = n => '0x' + n.repeat(20);
  // Two pools, 5 and 9 WETH deep; the wallet bought in the shallower one.
  chain.pool(coin('d1'), WETH, UNIV2, '0x' + 'a1'.repeat(20), 5n * 10n ** 18n);
  chain.pool(coin('d1'), WETH, AERO, '0x' + 'a2'.repeat(20), 9n * 10n ** 18n);
  const seen = { addresses: ['0x' + 'a1'.repeat(20)], v4: [] };
  const at = (min, s = seen, c = coin('d1')) => budgets.routeFor('base', CONTRACT, c, WETH, s, min);
  assert.deepEqual([(await at(4n * 10n ** 18n)).route.venue, (await at(4n * 10n ** 18n)).matched], [UNIV2.venue, true], 'the wallet\'s own pool');
  assert.deepEqual([(await at(6n * 10n ** 18n)).route.venue, (await at(6n * 10n ** 18n)).matched], [AERO.venue, false], 'the wallet\'s is under the budget\'s depth: the deepest');
  env.zeroExApiKey = '';
  assert.match((await at(10n * 10n ** 18n)).none, /its pools with WETH on the venues the contract has are thinner than the budget's depth \(and no 0x API key/);
  env.zeroExApiKey = 'stand-in';
  const thin = await at(10n * 10n ** 18n);
  assert.deepEqual([thin.zeroEx, thin.route.venue], [true, 255], 'thinner than the budget\'s depth: through 0x (ZX-3)');
  // No pool at all: through 0x; a pool that can't be read: not through 0x.
  assert.equal((await at(1n, null, coin('d2'))).zeroEx, true);
  chain.pool(coin('d3'), WETH, UNIV2, '0x' + 'a3'.repeat(20), 10n ** 18n);
  chain.poolReadFails = '0x' + 'a3'.repeat(20);
  assert.match((await at(1n, null, coin('d3'))).none, /not every pool of it could be read .*its depth couldn't be read/);
});

test('DexScreener answering with no pair list is an error, not "no pairs" (the pools finder then counts it unread)', async t => {
  const axios = require('axios');
  const get = axios.get;
  t.after(() => { axios.get = get; });
  axios.get = async () => ({ data: { schemaVersion: '1.0.0', pairs: null } });
  await assert.rejects(realTokenPairs('base', '0x' + 'c9'.repeat(20)), /DexScreener gave no pair list/);
  axios.get = async () => ({ data: [] });
  assert.deepEqual(await realTokenPairs('base', '0x' + 'c9'.repeat(20)), [], 'an empty list is no pairs');
});
