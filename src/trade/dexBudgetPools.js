/**
 * A coin's pools on the venues the DEX Budgets contract has (docs/BUDGET_ORDERS.md "DEX pools", "Through 0x"), each with
 * its depth as the contract measures it: the quote asset's side at the pool's current price (`_state` in
 * RektBullDexBudgets.sol). The trade service reads it to choose where a copy buys; the checks service reads it again,
 * on its own connection, before it signs a buy through 0x, which it refuses while any of these pools holds at least the
 * budget's depth (the 0x audit's ZX-2 and ZX-3).
 *
 * Where the routes come from, each one then confirmed by the contract's own lookup (poolOf), never taken on trust:
 *   - the venues' usual settings (dexBudgetTx.candidates: the standard fee tiers and tick spacings), every fee tier a
 *     v3 factory may have enabled (ALL_V3_FEES), and every tick spacing a Slipstream factory lists (CK2-7);
 *   - every pair DexScreener lists for the coin with the budget's quote asset (with the wrapped native coin, also a v4
 *     pool in the native coin): a pool's factory and its own fee or tick spacing, read from the pool itself, and a v4
 *     pool's key from Uniswap's PositionManager (checked against the pool's id), so a pool at any fee tier or tick
 *     spacing is found, not only at the usual ones;
 *   - routes the caller already found (the copied wallet's own v4 pool).
 * A pair that may be a listed venue's but couldn't be read, and a pool whose depth couldn't be read, are reported in
 * `unread`: never taken for no pool. With `minDepth` (the checks service, for a buy through 0x), a v4 pair whose key
 * can't be read but whose depth, read from its id alone, is under it isn't (CK2-5).
 */
const { ethers } = require('ethers');
const { PARAMS, LOOKUP, SWAP } = require('./dexBudgetParams');
const tx = require('./dexBudgetTx');

const ZERO = ethers.ZeroAddress;
const Q96 = 1n << 96n;
const MAX_PAIRS = 40; // DexScreener's deepest pairs of the coin with the quote asset, read onchain
// Every fee tier a v3 factory may have enabled (Uniswap v3 enables 200, 300 and 400 on Base and Arbitrum besides its
// usual four; PancakeSwap v3 uses 2500): each one asked of the contract's lookup, not only the usual ones, so a pool at
// an unusual tier is found even before DexScreener lists it (the checks audit, CK2-7).
const ALL_V3_FEES = [100, 200, 300, 400, 500, 2500, 3000, 10000];
const TICK_SPACINGS = ['function tickSpacings() view returns (int24[])'];

// Uniswap v4's PositionManager, read onchain on 14 December 2026 (each one's poolManager() is the PoolManager the
// contract has on that chain). None is listed for Robinhood Chain: a v4 pair DexScreener lists there is unread.
const V4_POSITIONS = {
  ethereum: '0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e',
  arbitrum: '0xd88f38f930b7952f2db2432cb002e7abbf3dd869',
  base: '0x7c5f5a4bbd8fd63184577525326123b519429bdc',
  bsc: '0x7a4a5c919ae2541aed11041a1aeee68f1287f95b',
};

const POOL = [
  'function factory() view returns (address)', 'function fee() view returns (uint24)', 'function tickSpacing() view returns (int24)',
  'function token0() view returns (address)', 'function getReserves() view returns (uint256, uint256)', 'function stableSwap() view returns (bool)',
  'function slot0() view returns (uint160)', 'function globalState() view returns (uint160)', 'function liquidity() view returns (uint128)',
];
const MANAGER = ['function extsload(bytes32) view returns (bytes32)'];
const POSITIONS = ['function poolKeys(bytes25) view returns (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)'];
const POOL_OF = ['function poolOf(address token, address quote, (uint8 venue, uint24 fee, int24 tickSpacing, bool native) r) view returns (address)'];
const V4_POOLS_SLOT = 6n; // the PoolManager's pools mapping, as the contract reads it
const V4_LIQUIDITY_OFFSET = 3n;

const keyOf = r => `${r.venue}:${Number(r.fee || 0)}:${Number(r.tickSpacing || 0)}:${!!r.native}`;
// A call the contract at that address answered with a revert or nothing: it isn't one (not a network error).
const refusedCall = err => err?.code === 'CALL_EXCEPTION' || err?.code === 'BAD_DATA';

/**
 * The pool's depth on the quote side, in the quote asset's smallest units, as the contract's `_state` reads it; null
 * when the contract wouldn't trade there (a Camelot stable pair). Throws when it can't be read.
 */
async function depthOf({ chain, provider, route, pool, token, quote }) {
  const v = PARAMS[chain].venues[route.venue - 1];
  const at = a => new ethers.Contract(a, POOL, provider);
  if (v.swapKind === SWAP.v2 || v.swapKind === SWAP.v2Priced) {
    const stable = await at(pool).stableSwap().catch(err => { if (refusedCall(err)) return false; throw err; });
    if (stable) return null;
    const [[r0, r1], t0] = await Promise.all([at(pool).getReserves(), at(pool).token0()]);
    const [rQuote, rCoin] = String(t0).toLowerCase() === quote ? [r0, r1] : [r1, r0];
    return BigInt(rCoin) === 0n ? 0n : BigInt(rQuote);
  }
  let sqrtP; let liq; let quoteIs0;
  if (v.swapKind === SWAP.v4) {
    const id = tx.v4PoolId(token, quote, route);
    const slot = BigInt(ethers.keccak256(ethers.concat([id, ethers.toBeHex(V4_POOLS_SLOT, 32)])));
    const m = new ethers.Contract(v.factory, MANAGER, provider);
    const [w0, w3] = await Promise.all([m.extsload(ethers.toBeHex(slot, 32)), m.extsload(ethers.toBeHex(slot + V4_LIQUIDITY_OFFSET, 32))]);
    sqrtP = BigInt(w0) & ((1n << 160n) - 1n);
    liq = BigInt(w3) & ((1n << 128n) - 1n);
    quoteIs0 = BigInt(route.native ? ZERO : quote) < BigInt(token);
  } else {
    const p = at(pool);
    const [s, l, t0] = await Promise.all([v.lookup === LOOKUP.poolByPair ? p.globalState() : p.slot0(), p.liquidity(), p.token0()]);
    sqrtP = BigInt(s); liq = BigInt(l); quoteIs0 = String(t0).toLowerCase() === quote;
  }
  if (sqrtP === 0n) return 0n;
  return quoteIs0 ? liq * Q96 / sqrtP : liq * sqrtP / Q96;
}

/**
 * A v4 pool's depth read from its id alone (its state in the PoolManager, as the contract reads it), when its key isn't
 * known: the larger of the two ways the quote asset could sit in it, so it is never under the real depth. Throws when it
 * can't be read.
 */
async function v4DepthBound({ chain, provider, id }) {
  const v = PARAMS[chain].venues.find(x => x.lookup === LOOKUP.v4);
  const slot = BigInt(ethers.keccak256(ethers.concat([id, ethers.toBeHex(V4_POOLS_SLOT, 32)])));
  const m = new ethers.Contract(v.factory, MANAGER, provider);
  const [w0, w3] = await Promise.all([m.extsload(ethers.toBeHex(slot, 32)), m.extsload(ethers.toBeHex(slot + V4_LIQUIDITY_OFFSET, 32))]);
  const sqrtP = BigInt(w0) & ((1n << 160n) - 1n);
  const liq = BigInt(w3) & ((1n << 128n) - 1n);
  if (sqrtP === 0n) return 0n;
  const a = liq * Q96 / sqrtP; const b = liq * sqrtP / Q96;
  return a > b ? a : b;
}

/** A DexScreener v4 pair's route, from its key in Uniswap's PositionManager: a route, null (not a listed pool), or throws. */
async function v4Route({ chain, provider, id, token, quote }) {
  const p = PARAMS[chain];
  const venue = p.venues.findIndex(v => v.lookup === LOOKUP.v4) + 1;
  if (!venue) return null;
  if (!V4_POSITIONS[chain]) throw new Error('its settings can\'t be read here (no Uniswap v4 PositionManager is listed for this chain)');
  const k = await new ethers.Contract(V4_POSITIONS[chain], POSITIONS, provider).poolKeys(id.slice(0, 52));
  const enc = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'address', 'uint24', 'int24', 'address'], [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks]));
  if (enc.toLowerCase() !== id) throw new Error('its settings can\'t be read (Uniswap\'s PositionManager doesn\'t know the pool)');
  if (String(k.hooks).toLowerCase() !== ZERO) return null; // a pool with a hook: not one the contract trades in
  const pair = [String(k.currency0).toLowerCase(), String(k.currency1).toLowerCase()];
  if (!pair.includes(token)) return null;
  const other = pair[0] === token ? pair[1] : pair[0];
  const native = other === ZERO;
  if (!(other === quote || (native && quote === p.wrapped.toLowerCase()))) return null;
  return { venue, fee: Number(k.fee), tickSpacing: Number(k.tickSpacing), native, name: p.venues[venue - 1].name };
}

/**
 * Every pool the contract has for `token` in `quote` on `chain`, with its depth: { pools: [{ venue, fee, tickSpacing,
 * native, name, pool, v4Id?, depth (a string, the quote asset's smallest units) }] (deepest first), unread: [why] }.
 * `provider` is the caller's own connection; `known`, routes it already found; `pairs`, DexScreener's pairs of the coin
 * (asked here when not given). Throws when the contract's own lookup can't be read.
 */
async function listedPools({ chain, provider, contract, token, quote, known = [], pairs = undefined, minDepth = null, pairsOf = (c, t) => require('../providers/dexscreener').tokenPairs(c, t) }) {
  const p = PARAMS[chain];
  if (!p) throw new Error(`no DEX Budgets on ${chain}`);
  token = String(token).toLowerCase(); quote = String(quote).toLowerCase();
  const routes = new Map();
  const add = r => { if (!routes.has(keyOf(r))) routes.set(keyOf(r), { venue: r.venue, fee: Number(r.fee || 0), tickSpacing: Number(r.tickSpacing || 0), native: !!r.native, name: r.name || p.venues[r.venue - 1].name }); };
  const unread = [];
  for (const r of tx.candidates(chain, quote)) add(r);
  for (const r of known) add(r);
  // Every tier a v3 factory may have enabled, and every tick spacing a Slipstream factory has (CK2-7).
  await Promise.all(p.venues.map(async (v, i) => {
    const base = { venue: i + 1, fee: 0, tickSpacing: 0, native: false, name: v.name };
    if (v.lookup === LOOKUP.getPoolFee) for (const fee of ALL_V3_FEES) add({ ...base, fee });
    else if (v.lookup === LOOKUP.getPoolTick) {
      try {
        for (const t of await new ethers.Contract(v.factory, TICK_SPACINGS, provider).tickSpacings()) add({ ...base, tickSpacing: Number(t) });
      } catch (err) {
        if (!refusedCall(err)) unread.push(`${v.name}'s tick spacings couldn't be read (${err.shortMessage || err.message})`);
      }
    }
  }));

  let listing = pairs;
  if (listing === undefined) listing = await pairsOf(chain, token).catch(err => { unread.push(`DexScreener couldn't list its pairs (${err.message})`); return []; });
  const wrapped = quote === p.wrapped.toLowerCase();
  const factories = new Map(p.venues.map((v, i) => [v.factory.toLowerCase(), i + 1]));
  const matching = (listing || []).filter(x => {
    const other = x.base === token ? x.quote : x.quote === token ? x.base : null;
    return other === quote || (wrapped && other === ZERO);
  });
  // Past MAX_PAIRS (the deepest first, by DexScreener's dollars), the rest aren't read: unread, so 0x isn't used. Each
  // pair's factory is read, so another DEX's pairs (dust anyone can open) are dropped, not counted as unread (CK2-5).
  const mine = matching.slice(0, MAX_PAIRS);
  if (matching.length > MAX_PAIRS) unread.push(`${matching.length - MAX_PAIRS} of its pairs past the ${MAX_PAIRS} deepest weren't read`);
  await Promise.all(mine.map(async x => {
    try {
      if (/^0x[0-9a-f]{64}$/.test(x.pair)) {
        let r;
        try { r = await v4Route({ chain, provider, id: x.pair, token, quote }); } catch (err) {
          // Its key unknown (a pool made straight on the PoolManager, or no PositionManager listed here): its depth from
          // its id alone, at most this much whatever its key. Under the budget's depth, it can't be the pool a coin is
          // bought in instead of 0x, so it isn't counted as unread (CK2-5).
          if (minDepth !== null && PARAMS[chain].venues.some(v => v.lookup === LOOKUP.v4)) {
            const bound = await v4DepthBound({ chain, provider, id: x.pair });
            if (bound < BigInt(minDepth)) return;
          }
          throw err;
        }
        if (r) add(r);
        return;
      }
      if (!ethers.isAddress(x.pair)) return;
      const pool = new ethers.Contract(x.pair, POOL, provider);
      let factory;
      try { factory = String(await pool.factory()).toLowerCase(); } catch (err) { if (refusedCall(err)) return; throw err; }
      const venue = factories.get(factory);
      if (!venue) return; // another DEX's pool
      const v = p.venues[venue - 1];
      const r = { venue, fee: 0, tickSpacing: 0, native: false, name: v.name };
      if (v.lookup === LOOKUP.getPoolFee) r.fee = Number(await pool.fee());
      else if (v.lookup === LOOKUP.getPoolTick) r.tickSpacing = Number(await pool.tickSpacing());
      else if (v.lookup === LOOKUP.v4) return;
      add(r);
    } catch (err) {
      unread.push(`DexScreener's ${x.dex || ''} pair ${x.pair}: ${err.shortMessage || err.message}`.replace(/ {2}/g, ' '));
    }
  }));

  const list = [...routes.values()];
  const lookup = new ethers.Contract(contract, POOL_OF, provider);
  const found = await Promise.all(list.map(r => lookup.poolOf(token, quote, tx.tuple(r)).then(a => String(a).toLowerCase())));
  const out = [];
  await Promise.all(list.map(async (r, i) => {
    if (found[i] === ZERO) return;
    const isV4 = p.venues[r.venue - 1].lookup === LOOKUP.v4;
    try {
      const depth = await depthOf({ chain, provider, route: r, pool: found[i], token, quote });
      if (depth === null) return;
      out.push({ ...r, pool: found[i], ...(isV4 ? { v4Id: tx.v4PoolId(token, quote, r) } : {}), depth: depth.toString() });
    } catch (err) {
      unread.push(`${r.name}'s pool ${isV4 ? tx.v4PoolId(token, quote, r) : found[i]}: its depth couldn't be read (${err.shortMessage || err.message})`);
    }
  }));
  out.sort((a, b) => (BigInt(b.depth) > BigInt(a.depth) ? 1 : BigInt(b.depth) < BigInt(a.depth) ? -1 : 0));
  return { pools: out, unread };
}

module.exports = { listedPools, depthOf, v4Route, v4DepthBound, keyOf, V4_POSITIONS, MAX_PAIRS, ALL_V3_FEES };
