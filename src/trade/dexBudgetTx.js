/**
 * RektBull's DEX Budgets contract (contracts/contracts/RektBullDexBudgets.sol, docs/BUDGET_ORDERS.md "DEX pools"), as
 * the trade service speaks to it: the user's calls (open, cancel, withdraw), the executor's (buy, sell, each with the
 * checker's signature), the reads, the events and the errors; and the routes a coin may trade on, found from the
 * venues' own factories through the contract (poolOf), never named by anyone else. contracts/test/dexBudgetsService
 * .test.js runs these against the contract itself, so this file can't drift from it.
 */
const { ethers } = require('ethers');
const meme = require('./memeBudgetTx');
const { PARAMS, LOOKUP, ZEROEX } = require('./dexBudgetParams');

const ROUTE = '(uint8 venue, uint24 fee, int24 tickSpacing, bool native)';
const BUDGETS = new ethers.Interface([
  'function openBudget((address executor, address checker, address quote, uint128 perTradeMax, uint128 periodMax, uint32 periodSecs, uint8 maxBuys, uint128 totalMax, uint256 maxMcap, uint128 minLiquidity, uint16 maxImpactBps, uint64 validUntil, uint16 maxLossBps) p) returns (uint256 id)',
  'function cancelBudget(uint256 id)',
  'function withdraw(address token)',
  'function endPosition(address token)',
  `function buy(uint256 id, address token, ${ROUTE} r, uint256 amountIn, uint256 minOut, uint64 deadline, bytes checkerSig, bytes swapData) returns (uint256 delivered)`,
  `function sell(address owner, address token, ${ROUTE} r, uint256 amount, uint256 minOut, uint64 deadline, bytes checkerSig, bytes swapData) returns (uint256 delivered)`,
  'function budgets(uint256 id) view returns (address owner, uint64 validUntil, uint16 maxLossBps, uint16 maxImpactBps, uint8 maxBuys, address executor, uint32 periodSecs, address checker, address quote, uint128 perTradeMax, uint128 periodMax, uint128 totalMax, uint128 totalUsed, uint128 minLiquidity, uint256 maxMcap)',
  'function positions(address owner, address token) view returns (uint256 budgetId, address executor, address checker, uint64 openedAt, uint16 maxLossBps, address quote, uint64 sellUntil, uint32 trades, uint128 cost, uint128 amount)',
  'function recentOf(uint256 id) view returns ((uint64 at, uint192 amount)[32])',
  'function holdOf(address owner) view returns (address)',
  `function poolOf(address token, address quote, ${ROUTE} r) view returns (address)`,
  `function checkDigest(uint256 id, address token, ${ROUTE} r, bool sell, uint256 amount, uint256 minOut, uint256 seq, uint64 deadline, bytes32 data) view returns (bytes32)`,
  'function checkUsed(bytes32 digest) view returns (bool)',
  'function venueOf(uint8 id) view returns ((uint8 lookup, uint8 swapKind, uint16 feeBps, address factory))',
  'function venueCount() view returns (uint256)',
  'function isQuote(address) view returns (bool)',
  'function budgetCount() view returns (uint256)',
  'function FEE_BPS() view returns (uint16)',
  'function FEE_WALLET() view returns (address)',
  'function WRAPPED() view returns (address)',
  'event HoldCreated(address indexed owner, address hold)',
  'event BudgetOpened(uint256 indexed id, address indexed owner, address executor, address checker, address quote, uint256 perTradeMax, uint256 periodMax, uint256 periodSecs, uint256 maxBuys, uint256 totalMax, uint256 maxMcap, uint256 minLiquidity, uint256 maxImpactBps, uint256 validUntil, uint256 maxLossBps)',
  'event BudgetCancelled(uint256 indexed id, address indexed owner)',
  'event BudgetBought(uint256 indexed id, address indexed owner, address indexed token, uint8 venue, address pool, uint256 amountIn, uint256 paid, uint256 fee, uint256 delivered, uint256 supply)',
  'event BudgetSold(address indexed owner, address indexed token, uint8 venue, address pool, uint256 sold, uint256 delivered, uint256 fee, uint256 cost, uint256 floor)',
  'event PositionWithdrawn(address indexed owner, address indexed token, uint256 amount)',
  'event PositionEnded(address indexed owner, address indexed token)',
  'error BadConfig()', 'error BadBudget()', 'error NotOwner()', 'error NotExecutor()', 'error Expired()', 'error NoMinimum()',
  'error OverTrade()', 'error OverPeriod()', 'error TooManyBuys()', 'error OverTotal()', 'error AboveMcap()', 'error CoinNotAllowed()',
  'error VenueNotAllowed()', 'error NotChecked()', 'error CheckUsed()', 'error ThinPool(uint256 depth, uint256 minimum)', 'error OverImpact(uint256 paid, uint256 atPoolPrice)',
  'error PositionElsewhere()', 'error OverPosition()', 'error BelowMinimum(uint256 delivered, uint256 minimum)',
  'error BelowFloor(uint256 delivered, uint256 floor)', 'error NotAllowed()', 'error SellEnded()',
]);
const ERC20 = meme.ERC20;
const MAX_IMPACT_BPS = 2_000;
const call = (to, data, label, value = 0n) => ({ to, data, value: '0x' + BigInt(value).toString(16), label });
const tuple = r => [Number(r.venue), Number(r.fee || 0), Number(r.tickSpacing || 0), !!r.native];

const openCall = (contract, p) => call(contract, BUDGETS.encodeFunctionData('openBudget', [[
  p.executor, p.checker, p.quote, p.perTradeMax, p.periodMax, p.periodSecs, p.maxBuys, p.totalMax, p.maxMcap, p.minLiquidity, p.maxImpactBps, p.validUntil, p.maxLossBps,
]]), 'Open the budget');
const cancelCall = (contract, id) => call(contract, BUDGETS.encodeFunctionData('cancelBudget', [id]), 'Cancel the budget');
const withdrawCall = (contract, token) => call(contract, BUDGETS.encodeFunctionData('withdraw', [token]), 'Withdraw the coins to your wallet');

/** The executor's calls, each carrying the checker's signature and its deadline. */
// `swapData`: a trade through 0x (venue ZEROEX), its Settler calldata, signed by the checker; a pool trade, none.
const buyData = (id, token, route, amountIn, minOut, deadline, sig, swapData = '0x') => BUDGETS.encodeFunctionData('buy', [id, token, tuple(route), amountIn, minOut, deadline, sig, swapData]);
const sellData = (owner, token, route, amount, minOut, deadline, sig, swapData = '0x') => BUDGETS.encodeFunctionData('sell', [owner, token, tuple(route), amount, minOut, deadline, sig, swapData]);

function budgetError(data) {
  const hex = typeof data === 'string' ? data.match(/0x[0-9a-fA-F]{8,}/)?.[0] : null;
  if (!hex) return null;
  try { const e = BUDGETS.parseError(hex); return e ? { name: e.name, args: [...e.args] } : null; } catch { return null; }
}

function events(logs, contract) {
  const out = [];
  for (const l of logs || []) {
    if (String(l.address).toLowerCase() !== String(contract).toLowerCase()) continue;
    try { const e = BUDGETS.parseLog(l); if (e) out.push({ name: e.name, args: e.args }); } catch { /* not ours */ }
  }
  return out;
}

/* ── Routes ── */

// The fee tiers and tick spacings tried, by how a venue finds its pools (the venues' own standard ones).
const V3_FEES = [100, 500, 2500, 3000, 10000]; // Uniswap v3 (100, 500, 3000, 10000) and PancakeSwap v3 (100, 500, 2500, 10000)
const SLIPSTREAM_TICKS = [1, 50, 100, 200, 2000];
const V4_POOLS = [[100, 1], [500, 10], [3000, 60], [10000, 200]]; // Uniswap v4's usual fee and tick spacing pairs

/** Every route a coin could trade on with this quote asset on a chain: { venue, fee, tickSpacing, native, name }. */
function candidates(chain, quote) {
  const p = PARAMS[chain];
  if (!p) return [];
  const out = [];
  p.venues.forEach((v, i) => {
    const venue = i + 1;
    const base = { venue, fee: 0, tickSpacing: 0, native: false, name: v.name };
    if (v.lookup === LOOKUP.getPoolFee) for (const fee of V3_FEES) out.push({ ...base, fee });
    else if (v.lookup === LOOKUP.getPoolTick) for (const tickSpacing of SLIPSTREAM_TICKS) out.push({ ...base, tickSpacing });
    else if (v.lookup === LOOKUP.v4) {
      const natives = String(quote).toLowerCase() === p.wrapped.toLowerCase() ? [false, true] : [false];
      for (const [fee, tickSpacing] of V4_POOLS) for (const native of natives) out.push({ ...base, fee, tickSpacing, native });
    } else out.push(base);
  });
  return out;
}

/** A hookless v4 pool's id, as the PoolManager keys it (and names it in its Swap event). */
function v4PoolId(token, quote, route) {
  const q = route.native ? ethers.ZeroAddress : quote;
  const [c0, c1] = BigInt(token) < BigInt(q) ? [token, q] : [q, token];
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'address', 'uint24', 'int24', 'address'], [c0, c1, route.fee, route.tickSpacing, ethers.ZeroAddress])).toLowerCase();
}

/**
 * The pools a transaction swapped in, from its receipt: every log's emitter, the pool ids the v4 PoolManagers named,
 * and (v4Fees) the fee each v4 pool's Swap event says it charged, which finds a pool whose fee and tick spacing aren't
 * the usual ones (v4RouteOf).
 */
function poolsIn(chain, logs) {
  const managers = new Set((PARAMS[chain]?.venues || []).filter(v => v.lookup === LOOKUP.v4).map(v => v.factory.toLowerCase()));
  const addresses = new Set(); const ids = new Set(); const v4Fees = {};
  for (const l of logs || []) {
    const a = String(l.address).toLowerCase();
    addresses.add(a);
    if (managers.has(a) && l.topics?.[1]) {
      const id = String(l.topics[1]).toLowerCase();
      ids.add(id);
      if (String(l.topics[0]).toLowerCase() === V4_SWAP && typeof l.data === 'string' && l.data.length === 2 + 64 * 6) {
        const fee = Number(BigInt('0x' + l.data.slice(2 + 64 * 5)));
        if (fee > 0 && fee <= 1_000_000) v4Fees[id] = fee;
      }
    }
  }
  return { addresses: [...addresses], v4: [...ids], v4Fees };
}

// Uniswap v4's Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96,
// uint128 liquidity, int24 tick, uint24 fee).
const V4_SWAP = ethers.id('Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)').toLowerCase();
const MAX_TICK_SPACING = 32767; // Uniswap v4's TickMath.MAX_TICK_SPACING

/**
 * The hookless v4 route whose pool id is `id`, for a pool with this fee: its tick spacing found by trying each one the
 * PoolManager allows, and native ETH or the wrapped coin, until the id matches exactly (a keccak of the whole key, so a
 * match can't be wrong). null when none does (a pool with a hook, or a fee its Swap event didn't show).
 */
const v4Found = new Map(); // (chain, token, quote, id, fee) → route or null: a miss tries every tick spacing (~0.4s)
async function v4RouteOf(chain, token, quote, id, fee) {
  const k = [chain, token, quote, id, fee].map(x => String(x).toLowerCase()).join(':');
  if (v4Found.has(k)) return v4Found.get(k);
  const r = await findV4Route(chain, token, quote, id, fee);
  if (v4Found.size >= 2000) v4Found.delete(v4Found.keys().next().value);
  v4Found.set(k, r);
  return r;
}
async function findV4Route(chain, token, quote, id, fee) {
  const p = PARAMS[chain];
  const venue = (p?.venues || []).findIndex(v => v.lookup === LOOKUP.v4) + 1;
  if (!venue || !(fee > 0 && fee <= 1_000_000) || !/^0x[0-9a-f]{64}$/.test(String(id))) return null;
  const natives = String(quote).toLowerCase() === p.wrapped.toLowerCase() ? [false, true] : [false];
  for (const native of natives) {
    const key = ethers.getBytes(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'address', 'uint24', 'int24', 'address'],
      (() => { const q = native ? ethers.ZeroAddress : quote; const [c0, c1] = BigInt(token) < BigInt(q) ? [token, q] : [q, token]; return [c0, c1, fee, 0, ethers.ZeroAddress]; })()));
    for (let t = 1; t <= MAX_TICK_SPACING; t++) {
      if (t % 2048 === 0) await new Promise(resolve => setImmediate(resolve)); // the rest of the service runs meanwhile
      key[125] = (t >> 16) & 0xff; key[126] = (t >> 8) & 0xff; key[127] = t & 0xff; // the tick spacing word's last 3 bytes
      if (ethers.keccak256(key) === id) return { venue, fee, tickSpacing: t, native, name: p.venues[venue - 1].name };
    }
  }
  return null;
}

const venueName = (chain, route) => {
  if (Number(route.venue) === ZEROEX.venue) return '0x';
  const v = PARAMS[chain]?.venues[Number(route.venue) - 1];
  if (!v) return 'an unknown venue';
  const tier = v.lookup === LOOKUP.getPoolFee || v.lookup === LOOKUP.v4 ? ` ${(Number(route.fee) / 10_000).toString()}%` : v.lookup === LOOKUP.getPoolTick ? ` (tick spacing ${route.tickSpacing})` : '';
  return `${v.name}${tier}${route.native ? ' (native)' : ''}`;
};

module.exports = {
  BUDGETS, ERC20, MAX_IMPACT_BPS, MAX_BUYS: meme.MAX_BUYS, MAX_UINT: meme.MAX_UINT,
  openCall, cancelCall, withdrawCall, approveCall: meme.approveCall, wrapCall: meme.wrapCall, buyData, sellData, budgetError, revertData: meme.revertData,
  room: meme.room, floorOf: meme.floorOf, events, plain: meme.plain, tuple,
  V3_FEES, SLIPSTREAM_TICKS, V4_POOLS, candidates, v4PoolId, poolsIn, v4RouteOf, venueName,
};
