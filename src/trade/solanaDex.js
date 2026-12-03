/**
 * The DEX pools and launchpads a Solana budget trades on beyond pump.fun (the order program's DEX_VENUES, `dex_buy` and
 * `dex_sell`; docs/BUDGET_ORDERS.md "Solana DEX pools and launchpads"): Raydium AMM v4, CPMM, CLMM and LaunchLab, Orca
 * Whirlpools, Meteora DLMM, DAMM v2 and DBC.
 *
 * A swap on these venues takes more than its pool: tick arrays (CLMM, Whirlpools) and bin arrays (DLMM) that depend on
 * the price and the direction, oracles, configs, fee vaults. Rather than rebuild each venue's client, a budget's trade
 * reuses a real swap in the same pool and direction, with its trader's accounts swapped for the budget's (transit, its
 * wrapped-SOL and coin accounts):
 *   - a copy buy reuses the copied wallet's own buy, moments old (it was seen on the stream);
 *   - a sale reuses the newest sale in the position's pool (read from the chain), or, on a venue whose swap doesn't
 *     depend on the direction's price ranges (AMM v4, CPMM, LaunchLab, DAMM v2, DBC), the position's own buy turned
 *     around.
 * Its amounts are written afresh (exact in, the budget's own least out), and an optional referrer or host-fee account
 * of the original trader is dropped. The program then checks the pool (its venue, its coins, its depth) and the
 * checker's signature of that exact trade; the venue itself checks its own accounts.
 */
const { P, WSOL } = require('./solanaOrderProgram');
const { encode: b58encode } = require('../lib/base58');

const disc = name => require('crypto').createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
const D = {
  swap: disc('swap'), swapV2: disc('swap_v2'), swap2: disc('swap2'),
  swapBaseInput: disc('swap_base_input'), swapBaseOutput: disc('swap_base_output'),
  buyExactIn: disc('buy_exact_in'), buyExactOut: disc('buy_exact_out'), sellExactIn: disc('sell_exact_in'), sellExactOut: disc('sell_exact_out'),
  swapExactOut: disc('swap_exact_out'), swapExactOut2: disc('swap_exact_out2'), swapWithPriceImpact: disc('swap_with_price_impact'), swapWithPriceImpact2: disc('swap_with_price_impact2'),
};
const POOL_STATE = Buffer.from([247, 237, 227, 245, 215, 195, 222, 70]);
const MIN_SQRT_PRICE = 4295048016n; // Orca's limits: a swap that may move the price as far as it goes
const MAX_SQRT_PRICE = 79226673515401279992447579055n;

/**
 * Each venue as the program has it (program, its single-pool swaps and where they take the pool, the pool's layout),
 * and how its swap's accounts are laid out for the trader:
 *   - roles(accounts.length, id): { trader, in, out } (the trader's accounts the swap takes from and pays to) or
 *     { trader, base, quote } (a launchpad: its coin and wrapped-SOL accounts, the side told by the instruction), or
 *     { trader, a, b } (Whirlpools: by the pool's two coins, the side told by the data);
 *     plus `drop`: an optional account of the original trader's (a referrer, a host fee) set to "none" (the program's id);
 *   - pairs: the accounts that trade places when the swap is turned around (null: it can't be).
 */
const VENUES = [
  {
    name: 'raydium_amm', label: 'Raydium AMM v4', program: P.raydiumAmm, swaps: [[[9], 1], [[11], 1], [[16], 1], [[17], 1]],
    poolDisc: Buffer.alloc(0), poolLen: 752, mintA: 400, mintB: 432, vaultA: 336, vaultB: 368, curve: false,
    roles: n => ({ trader: n - 1, in: n - 3, out: n - 2 }),
    pairs: n => [[n - 3, n - 2]],
    data: (id, n, amount, minOut) => Buffer.concat([Buffer.from([n >= 17 ? 9 : 16]), u64(amount), u64(minOut)]),
  },
  {
    name: 'raydium_cpmm', label: 'Raydium CPMM', program: P.raydiumCpmm, swaps: [[D.swapBaseInput, 3], [D.swapBaseOutput, 3]],
    poolDisc: POOL_STATE, poolLen: 0, mintA: 168, mintB: 200, vaultA: 72, vaultB: 104, curve: false,
    roles: () => ({ trader: 0, in: 4, out: 5 }),
    pairs: () => [[4, 5], [6, 7], [8, 9], [10, 11]],
    data: (id, n, amount, minOut) => Buffer.concat([D.swapBaseInput, u64(amount), u64(minOut)]),
  },
  {
    name: 'raydium_clmm', label: 'Raydium CLMM', program: P.raydiumClmm, swaps: [[D.swap, 2], [D.swapV2, 2]],
    poolDisc: POOL_STATE, poolLen: 0, mintA: 73, mintB: 105, vaultA: 137, vaultB: 169, curve: false,
    roles: () => ({ trader: 0, in: 3, out: 4 }),
    pairs: null, // its tick arrays depend on the direction
    // amount, other_amount_threshold, sqrt_price_limit_x64 (0: no limit), is_base_input
    data: (id, n, amount, minOut) => Buffer.concat([id, u64(amount), u64(minOut), Buffer.alloc(16), Buffer.from([1])]),
  },
  {
    name: 'raydium_launchlab', label: 'Raydium LaunchLab', program: P.launchLab,
    swaps: [[D.buyExactIn, 4], [D.buyExactOut, 4], [D.sellExactIn, 4], [D.sellExactOut, 4]],
    poolDisc: POOL_STATE, poolLen: 0, mintA: 205, mintB: 237, vaultA: 269, vaultB: 301, curve: true,
    roles: () => ({ trader: 0, base: 5, quote: 6 }),
    pairs: () => [],
    sideOf: id => (id.equals(D.buyExactIn) || id.equals(D.buyExactOut) ? 'buy' : 'sell'),
    // amount_in, minimum_amount_out, share_fee_rate (none)
    data: (id, n, amount, minOut, side) => Buffer.concat([side === 'buy' ? D.buyExactIn : D.sellExactIn, u64(amount), u64(minOut), u64(0)]),
  },
  {
    name: 'orca_whirlpool', label: 'Orca Whirlpools', program: P.whirlpool, swaps: [[D.swap, 2], [D.swapV2, 4]],
    poolDisc: Buffer.from([63, 149, 209, 12, 225, 128, 99, 9]), poolLen: 0, mintA: 101, mintB: 181, vaultA: 133, vaultB: 213, curve: false,
    roles: (n, id) => (id.equals(D.swap) ? { trader: 1, a: 3, b: 5 } : { trader: 3, a: 7, b: 9 }),
    pairs: null, // its tick arrays depend on the direction
    aToB: data => data[41] === 1,
    // amount, other_amount_threshold, sqrt_price_limit, amount_specified_is_input, a_to_b (+ swap_v2's remaining-accounts info, kept)
    data: (id, n, amount, minOut, side, t) => Buffer.concat([id, u64(amount), u64(minOut), u128(t.aToB ? MIN_SQRT_PRICE : MAX_SQRT_PRICE), Buffer.from([1, t.aToB ? 1 : 0]),
      id.equals(D.swapV2) ? (t.data.length > 42 ? t.data.subarray(42) : Buffer.from([0])) : Buffer.alloc(0)]),
  },
  {
    name: 'meteora_dlmm', label: 'Meteora DLMM', program: P.meteoraDlmm,
    swaps: [[D.swap, 0], [D.swap2, 0], [D.swapExactOut, 0], [D.swapExactOut2, 0], [D.swapWithPriceImpact, 0], [D.swapWithPriceImpact2, 0]],
    poolDisc: Buffer.from([33, 11, 49, 98, 181, 101, 177, 13]), poolLen: 0, mintA: 88, mintB: 120, vaultA: 152, vaultB: 184, curve: false,
    roles: () => ({ trader: 10, in: 4, out: 5, drop: [9] }),
    pairs: null, // its bin arrays depend on the direction
    // swap: amount_in, min_amount_out; swap2 also carries its remaining-accounts info, kept from the original
    data: (id, n, amount, minOut, side, t) => (dlmmV2(id)
      ? Buffer.concat([D.swap2, u64(amount), u64(minOut), dlmmSuffix(t.data)])
      : Buffer.concat([D.swap, u64(amount), u64(minOut)])),
  },
  {
    name: 'meteora_damm_v2', label: 'Meteora DAMM v2', program: P.meteoraDammV2, swaps: [[D.swap, 1], [D.swap2, 1]],
    poolDisc: Buffer.from([241, 154, 109, 4, 17, 177, 109, 188]), poolLen: 0, mintA: 168, mintB: 200, vaultA: 232, vaultB: 264, curve: false,
    roles: () => ({ trader: 8, in: 2, out: 3, drop: [11] }),
    pairs: () => [[2, 3]],
    data: (id, n, amount, minOut) => Buffer.concat([D.swap, u64(amount), u64(minOut)]),
  },
  {
    name: 'meteora_dbc', label: 'Meteora DBC', program: P.meteoraDbc, swaps: [[D.swap, 2], [D.swap2, 2]],
    poolDisc: Buffer.from([213, 224, 5, 209, 98, 69, 119, 92]), poolLen: 0, mintA: 136, mintB: null, vaultA: 168, vaultB: 200, curve: true,
    roles: () => ({ trader: 9, in: 3, out: 4, drop: [12] }),
    pairs: () => [[3, 4]],
    data: (id, n, amount, minOut) => Buffer.concat([D.swap, u64(amount), u64(minOut)]),
  },
];

function u64(n) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; }
function u128(n) { const b = Buffer.alloc(16); b.writeBigUInt64LE(BigInt(n) & ((1n << 64n) - 1n)); b.writeBigUInt64LE(BigInt(n) >> 64n, 8); return b; }
const dlmmV2 = id => [D.swap2, D.swapExactOut2, D.swapWithPriceImpact2].some(x => x.equals(id));
/** A DLMM v2 swap's remaining-accounts info, after its arguments (they differ in length between its three swaps). */
function dlmmSuffix(data) {
  const id = data.subarray(0, 8);
  if (id.equals(D.swap2) || id.equals(D.swapExactOut2)) return data.subarray(24);
  // swap_with_price_impact2: amount_in, active_id (Option<i32>), max_price_impact_bps (u16)
  return data.subarray(16 + (data[16] === 1 ? 5 : 1) + 2);
}

const byProgram = new Map(VENUES.map(v => [v.program, v]));
const byName = new Map(VENUES.map(v => [v.name, v]));

/** The venue `program` is and, when `data` is one of its single-pool swaps, its id and where it takes the pool. */
function swapOf(program, data) {
  const v = byProgram.get(program);
  if (!v) return null;
  const hit = v.swaps.find(([id]) => data.length >= id.length && Buffer.from(id).equals(data.subarray(0, id.length)));
  return hit ? { venue: v, id: Buffer.from(hit[0]), poolIndex: hit[1] } : null;
}

const key = (d, o) => b58encode(d.subarray(o, o + 32));

/**
 * The pool's two sides, read as the program reads them: { wsolVault, coinVault, coinIsA } when `pool` is venue `v`'s
 * pool between `coin` and wrapped SOL (a launchpad's: the coin as its base), else { refused: why }. Meteora DBC's
 * pools don't record the quote coin: the quote vault's own coin is checked by the program (and by the checks service).
 */
function poolSides(v, account, coin) {
  if (!account) return { refused: 'the pool account couldn\'t be read' };
  if (account.owner !== v.program) return { refused: `the pool isn't ${v.label}'s` };
  const d = account.data;
  const end = Math.max(v.mintA, v.mintB ?? 0, v.vaultA, v.vaultB) + 32;
  if (d.length < end || !d.subarray(0, v.poolDisc.length).equals(v.poolDisc) || (v.poolLen && d.length !== v.poolLen)) return { refused: `it isn't a ${v.label} pool` };
  if (coin === WSOL) return { refused: 'wrapped SOL isn\'t a coin a budget buys' };
  const a = key(d, v.mintA); const b = v.mintB === null ? null : key(d, v.mintB);
  if (a === coin && (b === null || b === WSOL)) return { wsolVault: key(d, v.vaultB), coinVault: key(d, v.vaultA), coinIsA: true, checkQuoteVault: b === null };
  if (!v.curve && a === WSOL && b === coin) return { wsolVault: key(d, v.vaultA), coinVault: key(d, v.vaultB), coinIsA: false };
  return { refused: v.curve ? 'it isn\'t this coin\'s own curve, priced in wrapped SOL' : 'it isn\'t a pool of this coin and wrapped SOL' };
}

/**
 * A transaction in one shape, from the RPC's getTransaction (json) or the stream's readTransaction: its keys, which of
 * them are writable, each token account's coin and owner, and every instruction (outer and inner) with its accounts.
 */
function fromRpc(t) {
  const m = t.transaction.message; const meta = t.meta || {};
  const la = meta.loadedAddresses || {};
  const keys = [...m.accountKeys, ...(la.writable || []), ...(la.readonly || [])];
  const h = m.header; const n = m.accountKeys.length;
  const writable = new Set(keys.filter((_, i) => (i < h.numRequiredSignatures ? i < h.numRequiredSignatures - h.numReadonlySignedAccounts
    : i < n ? i < n - h.numReadonlyUnsignedAccounts : i < n + (la.writable || []).length)));
  const tokenAccounts = new Map();
  for (const b of [...(meta.preTokenBalances || []), ...(meta.postTokenBalances || [])]) tokenAccounts.set(keys[b.accountIndex], { mint: b.mint, owner: b.owner || null });
  const b58d = require('../lib/base58').decode;
  const instructions = [];
  const push = i => instructions.push({ program: keys[i.programIdIndex], accounts: i.accounts.map(x => keys[x]), data: Buffer.from(b58d(i.data)) });
  for (const i of m.instructions) push(i);
  for (const g of meta.innerInstructions || []) for (const i of g.instructions) push(i);
  const tables = (m.addressTableLookups || []).map(l => l.accountKey);
  return { signature: t.transaction.signatures?.[0] || null, keys, writable, tokenAccounts, instructions, tables, failed: !!meta.err };
}

/** The roles of a swap's accounts, as addresses: { trader, coinAccount, wsolAccount, side } or null when it isn't a trade of `coin` for wrapped SOL. */
function sidesOf(tx, ins, s, coin) {
  const v = s.venue; const acc = ins.accounts;
  const r = v.roles(acc.length, s.id);
  const mintOf = a => tx.tokenAccounts.get(a)?.mint || null;
  let coinAt; let wsolAt; let side;
  if (r.base !== undefined) {
    side = v.sideOf(s.id); coinAt = r.base; wsolAt = r.quote;
  } else if (r.a !== undefined) {
    const aToB = v.aToB(ins.data);
    const aMint = mintOf(acc[r.a]); const bMint = mintOf(acc[r.b]);
    if (aMint === coin) { coinAt = r.a; wsolAt = r.b; side = aToB ? 'sell' : 'buy'; } else if (bMint === coin) { coinAt = r.b; wsolAt = r.a; side = aToB ? 'buy' : 'sell'; } else return null;
  } else {
    const inMint = mintOf(acc[r.in]); const outMint = mintOf(acc[r.out]);
    // A wrapped-SOL account opened and closed inside the transaction leaves no balance: it's the side that isn't the coin.
    if (inMint === coin && (outMint === WSOL || outMint === null)) { coinAt = r.in; wsolAt = r.out; side = 'sell'; } else if (outMint === coin && (inMint === WSOL || inMint === null)) { coinAt = r.out; wsolAt = r.in; side = 'buy'; } else return null;
  }
  if (mintOf(acc[coinAt]) !== coin) return null;
  return { trader: acc[r.trader], coinAt, wsolAt, traderAt: r.trader, side };
}

/**
 * The swaps of `coin` for wrapped SOL in a transaction, on the venues budgets trade on: [{ venue, pool, side, template }]
 * (template: what `rebuild` needs). On a launchpad, only the coin's own curve. `trader` narrows it to that wallet's.
 */
function swapsIn(tx, coin, { trader = null } = {}) {
  if (tx.failed) return [];
  const out = [];
  for (const ins of tx.instructions) {
    const s = swapOf(ins.program, ins.data);
    if (!s || ins.accounts.length <= s.poolIndex) continue;
    const sides = sidesOf(tx, ins, s, coin);
    if (!sides) continue;
    // The copied wallet's own trade: its token account for the coin is its own, whoever signs the venue's swap (an
    // aggregator's or a bot's program may).
    if (trader && tx.tokenAccounts.get(ins.accounts[sides.coinAt])?.owner !== trader) continue;
    out.push({
      venue: s.venue.name, program: s.venue.program, pool: ins.accounts[s.poolIndex], side: sides.side,
      template: {
        venue: s.venue.name, id: s.id.toString('hex'), side: sides.side, data: ins.data.toString('base64'),
        accounts: ins.accounts.map(a => ({ address: a, writable: tx.writable.has(a) })),
        coinAt: sides.coinAt, wsolAt: sides.wsolAt, traderAt: sides.traderAt, source: tx.signature,
        // The original's address lookup tables: the copy uses them too, or its venue's accounts wouldn't fit.
        tables: tx.tables || [],
      },
    });
  }
  return out;
}

/** The template turned around (buy ↔ sell), on a venue whose swap doesn't depend on the direction's price ranges; else null. */
function turned(t) {
  const v = byName.get(t.venue);
  if (!v.pairs) return null;
  const accounts = t.accounts.map(a => ({ ...a }));
  let { coinAt, wsolAt } = t;
  for (const [i, j] of v.pairs(accounts.length)) {
    [accounts[i], accounts[j]] = [accounts[j], accounts[i]];
    if (coinAt === i) coinAt = j; else if (coinAt === j) coinAt = i;
    if (wsolAt === i) wsolAt = j; else if (wsolAt === j) wsolAt = i;
  }
  return { ...t, accounts, coinAt, wsolAt, side: t.side === 'buy' ? 'sell' : 'buy', source: `${t.source} (turned around)` };
}

/**
 * The swap a budget's transit makes from a template in the same pool and direction: { programId, accounts: [{ pubkey,
 * isSigner, isWritable }], data } for solanaBudgetTx, the trader's accounts replaced by transit's (`transit`,
 * `transitCoin`, `transitWsol`), its optional referrer dropped, and `amount` in for at least `minOut` out.
 */
function rebuild(t, { side, transit, transitCoin, transitWsol, amount, minOut }) {
  if (t.side !== side) throw new Error(`the template is a ${t.side}, not a ${side}`);
  const v = byName.get(t.venue);
  const id = Buffer.from(t.id, 'hex'); const data = Buffer.from(t.data, 'base64');
  const r = v.roles(t.accounts.length, id);
  const accounts = t.accounts.map(a => ({ pubkey: a.address, isSigner: false, isWritable: a.writable }));
  const set = (i, pubkey, isWritable) => { accounts[i] = { pubkey, isSigner: false, isWritable }; };
  set(t.traderAt, transit, true);
  set(t.coinAt, transitCoin, true);
  set(t.wsolAt, transitWsol, true);
  for (const i of r.drop || []) set(i, v.program, false);
  // The original trader appears nowhere else (a bot's or aggregator's authority would): refused rather than passed on.
  const original = t.accounts[t.traderAt].address;
  if (accounts.some(a => a.pubkey === original)) throw new Error('the template names its trader where it can\'t be replaced');
  const aToB = v.aToB ? (t.coinAt === r.a ? side === 'sell' : side === 'buy') : undefined;
  return { programId: v.program, accounts, data: v.data(id, accounts.length, amount, minOut, side, { data, aToB }) };
}

/**
 * The newest swap of `coin` in `pool` in the direction `side`, from the pool's recent transactions on the chain (at most
 * `look` of them read): its template, or null. Kept a minute: an exit retried soon after reuses it.
 */
async function recentSwap({ pool, coin, side, look = 12 }) {
  const rpc = require('../providers/rpc');
  const { cached } = require('../lib/cache');
  return cached(`solana:dex:recent:${pool}:${coin}:${side}`, 60, async () => {
    const sigs = await rpc.solanaRpc('getSignaturesForAddress', [pool, { limit: 25 }]);
    let read = 0;
    for (const s of sigs || []) {
      if (s.err) continue;
      if (read++ >= look) break;
      const t = await rpc.solanaRpc('getTransaction', [s.signature, { encoding: 'json', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }]).catch(() => null);
      if (!t) continue;
      const hit = swapsIn(fromRpc(t), coin).find(x => x.pool === pool && x.side === side);
      if (hit) return hit.template;
    }
    return null;
  });
}

module.exports = { recentSwap, VENUES, byName, byProgram, swapOf, poolSides, fromRpc, swapsIn, turned, rebuild, D, MIN_SQRT_PRICE, MAX_SQRT_PRICE };
